export * as Pdf from "./pdf.js"

import type { Block, Placed } from "./extract.js"

/**
 * The PDF extractor's id and version as a representation records them. The version names pdf.js too, because a
 * different pdf.js can lay the same bytes out as different text.
 */
export const ID = "research-pdf"
export const PDFJS = "6.4.299"
export const VERSION = `2+pdfjs-${PDFJS}`

export interface Extracted {
  readonly blocks: Block[]
  readonly pages: number
  /** Lines dropped as running headers, footers or page numbers. */
  readonly dropped: number
}

type Box = [number, number, number, number]

interface Line {
  text: string
  readonly page: number
  readonly size: number
  box: Box
}

interface TextItem {
  readonly str: string
  readonly transform: readonly number[]
  readonly width: number
  readonly height: number
  readonly hasEOL: boolean
}

/**
 * Reads the text layer of a PDF into blocks, each run of which keeps the page and box it was printed in. A PDF
 * without a text layer (a scan) yields no blocks; OCR is not done here.
 *
 * GUESS: reading order is the content stream's order, which is right for most born-digital papers (LaTeX, Word) and
 * wrong for some two-column layouts and for tables.
 */
export async function blocks(bytes: Uint8Array): Promise<Extracted> {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  // pdf.js takes ownership of the buffer it is given, so it reads a copy.
  const task = getDocument({ data: bytes.slice(), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
  try {
    const document = await task.promise
    const pages: { lines: Line[]; height: number }[] = []
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number)
      const content = await page.getTextContent()
      const items = respace(content.items as TextItem[], await spacesOf(page, OPS))
      const [, y0, , y1] = page.view
      pages.push({ lines: linesOf(items, number), height: Math.abs(y1 - y0) || 792 })
      page.cleanup()
    }
    const kept = dropRunning(pages)
    return {
      blocks: group(kept.lines),
      pages: document.numPages,
      dropped: kept.dropped,
    }
  } finally {
    await task.destroy()
  }
}

/**
 * The page's characters in content-stream order with the spaces the PDF itself draws, read from the operator list,
 * which keeps space glyphs that the text content drops. Some OCR layers (JSTOR's, for one) end every word with a space
 * glyph and then place the next word a little left of where that space ends; pdf.js reads the overlap as kerning and
 * drops the space, so `of these problems` comes out `of theseproblems`. Only spaces the PDF draws are put back.
 */
async function spacesOf(
  page: { getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }> },
  OPS: Record<string, number>,
) {
  const list = await page.getOperatorList()
  let text = ""
  for (let index = 0; index < list.fnArray.length; index++) {
    if (list.fnArray[index] !== OPS.showText) continue
    for (const glyph of (list.argsArray[index]?.[0] ?? []) as unknown[]) {
      if (glyph === null || typeof glyph !== "object") continue
      const { unicode, isSpace } = glyph as { unicode?: string; isSpace?: boolean }
      text += isSpace || /^\s+$/.test(unicode ?? "") ? " " : (unicode ?? "")
    }
  }
  // Text content applies compatibility normalization (ligatures); match it.
  return text.normalize("NFKC")
}

/**
 * Puts back the spaces the text content lost, by walking its characters alongside the operator list's. Both come from
 * the same content stream in the same order, so a space between two characters in the operator list belongs between
 * them in the item too. If the two stop agreeing, the page is left as pdf.js read it.
 */
function respace(items: readonly TextItem[], drawn: string): TextItem[] {
  const glyphs = [...drawn]
  let at = 0
  const out: TextItem[] = []
  for (const item of items) {
    let str = ""
    for (const char of item.str) {
      if (/\s/.test(char)) {
        str += char
        continue
      }
      let spaced = false
      while (at < glyphs.length && glyphs[at] !== char) {
        if (!/\s/.test(glyphs[at]!)) return [...items]
        spaced = true
        at++
      }
      if (at >= glyphs.length) return [...items]
      if (spaced && !str.endsWith(" ")) str += " "
      str += char
      at++
    }
    out.push({ ...item, str })
  }
  return out
}

/** Items that share a baseline join into a line; a gap wider than a fifth of the font size becomes a space. */
function linesOf(items: readonly TextItem[], page: number): Line[] {
  const lines: Line[] = []
  let current: Line | undefined
  let endX = 0
  let broken = false
  for (const item of items) {
    const size = Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0) || item.height
    const x = item.transform[4] ?? 0
    const y = item.transform[5] ?? 0
    if (item.str.trim() === "") {
      if (item.str.length > 0 && current !== undefined && !current.text.endsWith(" ")) current.text += " "
      if (item.hasEOL) broken = true
      continue
    }
    // Rounded to a hundredth of a point, so every verifier writes the same number in canonical JSON.
    const box: Box = [round(x), round(y), round(x + item.width), round(y + size)]
    const sameLine =
      current !== undefined && !broken && Math.abs(y - current.box[1]) < Math.max(current.size, size) * 0.5
    if (!sameLine) {
      if (current !== undefined) lines.push(current)
      current = { text: item.str, page, size, box }
    } else {
      const gap = x - endX
      if (gap > size * 0.2 && !current!.text.endsWith(" ") && !item.str.startsWith(" ")) current!.text += " "
      current!.text += item.str
      current!.box = [
        Math.min(current!.box[0], box[0]),
        Math.min(current!.box[1], box[1]),
        Math.max(current!.box[2], box[2]),
        Math.max(current!.box[3], box[3]),
      ]
    }
    endX = x + item.width
    broken = item.hasEOL
  }
  if (current !== undefined) lines.push(current)
  return lines.flatMap((line) => {
    const text = line.text.replace(/\s+/g, " ").trim()
    return text === "" ? [] : [{ ...line, text }]
  })
}

/**
 * Drops page furniture: bare page numbers, and running heads and feet, from the edges of each page. A line is at an
 * edge when it is in the top eighth (12%) of its page, or in the bottom eighth and among the page's three lowest lines,
 * so footnotes in the bottom margin are not candidates. An edge line is a running head when its first two words of four
 * or more letters (or, lacking any, its letters) recur at an edge of at least three pages and a quarter of all pages.
 * Keying on long words ignores page numbers, volume numbers and OCR misreadings of them (`XXI1`, `4II`), and a quarter
 * rather than a half catches journals that alternate a left head and a right head.
 *
 * GUESS: the thresholds were tuned on half of the C3 corpus; a short heading that repeats at the top of a quarter of
 * the pages would be dropped too.
 */
function dropRunning(pages: readonly { lines: Line[]; height: number }[]) {
  const edges = new Set<Line>()
  for (const page of pages) {
    for (const line of page.lines) if (line.box[1] > page.height * 0.88) edges.add(line)
    const lowest = page.lines.toSorted((a, b) => a.box[1] - b.box[1]).slice(0, 3)
    for (const line of lowest) if (line.box[1] < page.height * 0.12) edges.add(line)
  }
  const shape = (text: string) => {
    const words = text.toLowerCase().match(/\p{L}{4,}/gu) ?? []
    return words.length > 0 ? words.slice(0, 2).join(" ") : text.toLowerCase().replace(/[^\p{L}]+/gu, "") || "#"
  }
  const seen = new Map<string, Set<number>>()
  for (const line of edges) seen.set(shape(line.text), (seen.get(shape(line.text)) ?? new Set()).add(line.page))
  const running = (text: string) => {
    const on = seen.get(shape(text))?.size ?? 0
    return pages.length >= 3 && on >= 3 && on >= pages.length / 4
  }
  let dropped = 0
  const lines = pages.flatMap((page) =>
    page.lines.filter((line) => {
      const drop = edges.has(line) && (/^(?:page\s+)?[0-9ivxlc]+$/i.test(line.text) || running(line.text))
      if (drop) dropped += 1
      return !drop
    }),
  )
  return { lines, dropped }
}

const NAMED_SECTION =
  /^(?:(?:\d+(?:\.\d+)*|[IVX]+|[A-Z])\.?\s+)?(abstract|introduction|background|related work|preliminaries|methods?|materials and methods|methodology|data|experiments?|results|results and discussion|discussion|limitations|conclusions?|acknowledge?ments?|references|bibliography|works cited|literature cited|appendix(?:\s+[A-Z0-9]{1,3}(?:[:.]\s.*)?)?)$/i
const NUMBERED_HEADING = /^((?:\d+\.)*\d+)\.?\s+[A-Z][^.!?]{0,100}$/
const REFERENCES = /^(references|bibliography|works cited|literature cited)$/i
const REFERENCE_START = /^(?:\[\d+\]|\d+\.\s)/

/**
 * Lines become blocks. A line is a heading when its font is clearly larger than the body's, or when it names a usual
 * section of a paper. A paragraph ends at a wide vertical gap, or after a short line that ends a sentence. Inside a
 * reference list, a line that starts `[n]` or `n.` starts a new entry.
 *
 * Footnotes are set aside and come out as their own blocks after the paragraph that was open when they were met, so a
 * sentence that runs onto the next page reads straight on instead of having that page's notes in its middle.
 *
 * GUESS: a word hyphenated across a line break is joined without its hyphen when the next line starts in lower case,
 * unless the document writes the hyphenated form elsewhere (`counter-history`), or both halves are words the document
 * uses and the joined form is not (`five-year`). Before a capital or a digit the hyphen is kept (`post-Marxist`,
 * `1977-1978`). The quote is then of the word as the document spells it, not of the glyphs as printed.
 */
function group(lines: readonly Line[]): Block[] {
  if (lines.length === 0) return []
  const body = bodySize(lines)
  const leading = median(
    lines.flatMap((line, index) => {
      const next = lines[index + 1]
      if (next === undefined || next.page !== line.page || Math.abs(next.size - body) > 0.5) return []
      const gap = line.box[1] - next.box[1]
      return gap > 0 ? [gap] : []
    }),
  )
  const notes = footnotes(lines, body)
  const words = vocabulary(lines)

  const blocks: Block[] = []
  const paragraph = builder(words)
  const note = builder(words)
  let deferred: Line[] = []
  let references = false
  const flush = (last = false) => {
    const done = paragraph.take()
    if (done !== undefined) blocks.push({ kind: "paragraph", ...done })
    if (deferred.length === 0) return
    // Hold the notes while the text before them is mid-sentence (a quotation set off on the next page, say).
    if (!last && done !== undefined && !SENTENCE_END.test(done.text)) return
    for (const line of deferred) {
      if (FOOTNOTE_START.test(line.text)) {
        const finished = note.take()
        if (finished !== undefined) blocks.push({ kind: "paragraph", ...finished })
      }
      note.append(line)
    }
    const finished = note.take()
    if (finished !== undefined) blocks.push({ kind: "paragraph", ...finished })
    deferred = []
  }

  let previous: Line | undefined
  let before: Line | undefined
  for (const line of lines) {
    // A footnote call drawn after its line lands on a line of its own (`38`, `39 40`); it would split the sentence.
    if (line.size < body * 0.8 && /^[\d\s,*†‡]+$/.test(line.text)) continue
    if (notes.has(line)) {
      deferred.push(line)
      continue
    }
    const large = line.size >= body * 1.15 && line.text.length <= 160
    const named = NAMED_SECTION.exec(line.text)
    const numbered = line.size >= body - 0.5 && NUMBERED_HEADING.test(line.text) && !references
    if (large || named !== null || numbered) {
      flush()
      const depth = /^((?:\d+\.)*\d+)/.exec(line.text)?.[1]?.split(".").length
      // Consecutive heading lines of one size are one heading wrapped over lines.
      const last = blocks.at(-1)
      if (
        last?.kind === "heading" &&
        previous !== undefined &&
        previous.size === line.size &&
        large &&
        depth === undefined
      ) {
        blocks.pop()
        const heading = builder(words)
        heading.restore(last.text, [...(last.layout ?? [])])
        heading.append(line)
        blocks.push({ kind: "heading", ...heading.take()!, level: last.level })
      } else {
        blocks.push({
          kind: "heading",
          text: line.text,
          level: depth ?? 1,
          layout: [{ start: 0, end: line.text.length, page: line.page, box: line.box }],
        })
      }
      references = REFERENCES.test((named?.[1] ?? line.text).trim())
      before = undefined
      previous = line
      continue
    }
    if (previous !== undefined && !paragraph.empty() && breaks(before, previous, line, { leading, body, references }))
      flush()
    paragraph.append(line)
    before = previous
    previous = line
  }
  flush(true)
  return blocks
}

const SENTENCE_END = /[.!?]["'”’)\]]*\d*$/

/**
 * The body text's font size: the largest size that carries at least a quarter of the characters. In a paper heavy with
 * notes, the notes' smaller size can carry more characters than the body's, so the plain median would be the notes'.
 */
function bodySize(lines: readonly Line[]) {
  const chars = new Map<number, number>()
  let total = 0
  for (const line of lines) {
    const size = Math.round(line.size * 2) / 2
    chars.set(size, (chars.get(size) ?? 0) + line.text.length)
    total += line.text.length
  }
  const common = [...chars].filter(([, count]) => count >= total / 4).map(([size]) => size)
  if (common.length === 0)
    return median(lines.flatMap((line) => Array<number>(Math.min(line.text.length, 200)).fill(line.size)))
  const size = Math.max(...common)
  // The representative size of that bucket, so lines compare against what pdf.js measured, not the rounded value.
  return median(lines.filter((line) => Math.round(line.size * 2) / 2 === size).map((line) => line.size))
}

/** A footnote starts with its number (or a mark), possibly run into the first word: `12 Ibid.`, `12Ibid.`, `* See`. */
const FOOTNOTE_START = /^(?:\d{1,3}|[*†‡§¹²³⁴⁵⁶⁷⁸⁹⁰]+)(?=[\s\p{L}("“‘'])/u
/** The same, allowing the marks OCR makes of a superscript number: `I`, `l`, `'`. */
const OCR_FOOTNOTE_START = /^(?:\d{1,3}|[*†‡§¹²³⁴⁵⁶⁷⁸⁹⁰]+|[Il'’]\s?(?=\p{Lu}))(?=[\s\p{L}("“‘'])/u

/**
 * The lines that are footnotes: on each page, the lines set smaller than the body that sit below the lowest line of
 * body text in their column, provided the first of them in that column starts like a note. A block quote in small type
 * sits above body text, so it is not taken.
 *
 * GUESS: notes are smaller than the body by more than half a point and come below all body text; endnotes, and notes
 * set at body size, are read as body text.
 */
function footnotes(lines: readonly Line[], body: number) {
  const notes = new Set<Line>()
  const byPage = new Map<number, Line[]>()
  for (const line of lines) byPage.set(line.page, [...(byPage.get(line.page) ?? []), line])
  const overlaps = (a: Line, b: Line) => a.box[0] < b.box[2] && b.box[0] < a.box[2]
  for (const page of byPage.values()) {
    const text = page.filter((line) => Math.abs(line.size - body) <= 0.5 && line.text.length >= 20)
    if (text.length === 0) continue
    // Below every line of body text in its own column: in two columns, notes sit under one column only.
    const zone = page
      .filter(
        (line) =>
          line.size < body - 0.5 && !text.some((other) => other.box[1] < line.box[1] - 1 && overlaps(other, line)),
      )
      .filter((line) => text.some((other) => other.box[1] > line.box[1] && overlaps(other, line)))
      .toSorted((a, b) => b.box[1] - a.box[1] || a.box[0] - b.box[0])
    const columns: Line[][] = []
    for (const line of zone) {
      const column = columns.find((lines) => overlaps(lines[0]!, line))
      if (column) column.push(line)
      else columns.push([line])
    }
    for (const column of columns)
      if (OCR_FOOTNOTE_START.test(column[0]!.text)) for (const line of column) notes.add(line)
  }
  return notes
}

/**
 * The words the document uses away from line ends, lower-cased, so a line-end hyphen can be resolved the way the
 * document itself spells the word: `counter-history` if it writes that elsewhere, `computation` if it writes that.
 */
function vocabulary(lines: readonly Line[]) {
  const words = new Set<string>()
  lines.forEach((line, index) => {
    const found = line.text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-\u2010][\p{L}\p{N}]+)*/gu) ?? []
    const from = index > 0 && HYPHEN_END.test(lines[index - 1]!.text) ? 1 : 0
    const to = HYPHEN_END.test(line.text) ? found.length - 1 : found.length
    for (const word of found.slice(from, to)) {
      words.add(word.replace(/\u2010/g, "-"))
      for (const part of word.split(/[-\u2010]/)) words.add(part)
    }
  })
  return words
}

const HYPHEN_END = /[\p{L}\p{N}][-\u2010\u00AD]$/u

/** Joins lines into one block's text, resolving a hyphen at the end of a line. */
function builder(words: ReadonlySet<string>) {
  let text = ""
  let layout: Placed[] = []
  return {
    empty: () => text === "",
    restore(from: string, placed: Placed[]) {
      text = from
      layout = placed
    },
    take() {
      if (text === "") return undefined
      const done = { text, layout }
      text = ""
      layout = []
      return done
    },
    append(line: Line) {
      if (text === "") {
        text = line.text
        layout = [{ start: 0, end: line.text.length, page: line.page, box: line.box }]
        return
      }
      if (HYPHEN_END.test(text)) {
        const join = joinAt(text, line.text, words)
        if (join === "drop") text = text.slice(0, -1)
        else if (join === "space") text += " "
        else if (text.endsWith("\u2010")) text = text.slice(0, -1) + "-"
      } else text += " "
      const start = text.length
      text += line.text
      layout.push({ start, end: text.length, page: line.page, box: line.box })
    },
  }
}

/** How a line ending `left-` joins the next line: drop the hyphen, keep it with no space, or keep a space. */
function joinAt(text: string, next: string, words: ReadonlySet<string>): "drop" | "keep" | "space" {
  if (text.endsWith("\u00AD")) return "drop"
  if (/^[\p{Lu}\p{N}]/u.test(next)) return "keep"
  if (!/^\p{Ll}/u.test(next)) return "space"
  const left = (/([\p{L}\p{N}]+)[-\u2010]$/u.exec(text)?.[1] ?? "").toLowerCase()
  const right = (/^[\p{L}\p{N}]+/u.exec(next)?.[0] ?? "").toLowerCase()
  const joined = left + right
  if (words.has(`${left}-${right}`) && !words.has(joined)) return "keep"
  if (words.has(joined)) return "drop"
  if (left.length >= 3 && right.length >= 3 && words.has(left) && words.has(right)) return "keep"
  return "drop"
}

/**
 * Whether a paragraph ends between `previous` and `line`. A line is short when it stops well before the right edge of
 * a neighbouring line in its column, so the measure holds in one- and two-column layouts alike.
 */
function breaks(
  before: Line | undefined,
  previous: Line,
  line: Line,
  measure: { leading: number; body: number; references: boolean },
) {
  if (measure.references && REFERENCE_START.test(line.text)) return true
  // A word broken across the lines continues the paragraph, whatever the gap or font.
  if (HYPHEN_END.test(previous.text) && /^\p{Ll}/u.test(line.text)) return false
  if (Math.abs(line.size - previous.size) > 0.5) return true
  const column = (other: Line | undefined) =>
    other !== undefined && other.page === previous.page && Math.abs(other.box[0] - previous.box[0]) < measure.body * 2
  const edge = Math.max(column(before) ? before!.box[2] : 0, column(line) ? line.box[2] : 0)
  const ended = /[.!?:]["'”’)\]]*$/.test(previous.text)
  if (ended && previous.box[2] < edge - measure.body * 3) return true
  if (line.page !== previous.page) return false
  const gap = previous.box[1] - line.box[1]
  // A line above the previous one starts a new column, and continues the paragraph.
  if (gap <= 0) return false
  return measure.leading > 0 && gap > measure.leading * 1.6
}

function median(values: readonly number[]) {
  if (values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function round(value: number) {
  return Math.round(value * 100) / 100
}
