export * as Ocr from "./ocr.js"

import fs from "node:fs"
import os from "node:os"
import { decodeEntities } from "./extract.js"

/**
 * OCR for the pages of a PDF that carry no text layer (a scan). It runs on this machine only, so no page leaves it.
 *
 * The engine is Tesseract, run as a program: it reads the page's scanned image from standard input and answers
 * hOCR, from which each line keeps its text, its box on the image and its size. Nothing is written to disk.
 */

/** A greyscale image, one byte a pixel, rows top to bottom. */
export interface Image {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
}

/** A line the engine read, in the image's pixels: origin at the top left, y down. */
export interface Line {
  readonly text: string
  /** Left, top, right, bottom. */
  readonly box: readonly [number, number, number, number]
  /** The line's baseline, as a y in pixels. */
  readonly baseline: number
  /** The line's type size in pixels (hOCR's `x_size`). */
  readonly size: number
}

export interface Engine {
  /** Recorded in the extractor's version, so text made by another engine or language can be told apart. */
  readonly id: string
  readonly version: string
  readonly language: string
  read(image: Image): Promise<Line[]>
}

/** Where Tesseract is installed when it is not on PATH (the Windows installer does not add it). */
const INSTALLED = [
  "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
  "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe",
  "/opt/homebrew/bin/tesseract",
  "/usr/local/bin/tesseract",
  "/usr/bin/tesseract",
]

/** The language OCR reads in, unless `OPENCODE_OCR_LANGUAGE` names others (Tesseract's form: `eng+deu`). */
export const LANGUAGE = "eng"

let found: Promise<Engine | undefined> | undefined

/**
 * The Tesseract on this machine, or undefined when there is none or it lacks the language. `OPENCODE_TESSERACT`
 * names the program when it is installed somewhere else. Looked for once per process.
 */
export function tesseract(): Promise<Engine | undefined> {
  found ??= locate()
  return found
}

async function locate(): Promise<Engine | undefined> {
  const named = process.env["OPENCODE_TESSERACT"]
  const program =
    named !== undefined && named !== ""
      ? named
      : (Bun.which("tesseract") ?? INSTALLED.find((candidate) => fs.existsSync(candidate)))
  if (program === undefined) return undefined
  const language = process.env["OPENCODE_OCR_LANGUAGE"] || LANGUAGE
  const version = await run(program, ["--version"]).then(
    (out) => /tesseract\s+v?(\d[\w.-]*)/i.exec(out.stdout + out.stderr)?.[1],
    () => undefined,
  )
  if (version === undefined) return undefined
  const listed = await run(program, ["--list-langs"]).then(
    (out) => (out.stdout + out.stderr).split(/\r?\n/).map((line) => line.trim()),
    (): string[] => [],
  )
  if (!language.split("+").every((each) => listed.includes(each))) return undefined
  return {
    id: "tesseract",
    version,
    language,
    async read(image) {
      const out = await run(program, ["stdin", "stdout", "-l", language, "hocr"], pgm(image))
      if (out.code !== 0) throw new Error(`tesseract exited ${out.code}: ${out.stderr.trim().slice(0, 200)}`)
      return hocrLines(out.stdout)
    },
  }
}

/** How many pages are read at once: Tesseract is held to one thread each, so pages share the cores. */
export const PARALLEL = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1))

async function run(program: string, args: readonly string[], stdin?: Uint8Array) {
  const child = Bun.spawn([program, ...args], {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // One thread per page; the pages run side by side instead.
    env: { ...process.env, OMP_THREAD_LIMIT: "1" },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

/** A binary PGM (P5), which Tesseract reads from standard input as it is. */
export function pgm(image: Image): Uint8Array {
  const header = new TextEncoder().encode(`P5\n${image.width} ${image.height}\n255\n`)
  const out = new Uint8Array(header.length + image.data.length)
  out.set(header)
  out.set(image.data, header.length)
  return out
}

/** The text lines of an hOCR page, in the order the engine read them. */
export function hocrLines(hocr: string): Line[] {
  const lines: Line[] = []
  const opening = /<span class='ocr_(?:line|header|caption|textfloat)'[^>]*title="([^"]*)"[^>]*>/g
  const starts = [...hocr.matchAll(opening)]
  for (const [index, match] of starts.entries()) {
    const title = match[1]!
    const body = hocr.slice(match.index + match[0].length, starts[index + 1]?.index ?? hocr.length)
    const words = [...body.matchAll(/<span class='ocrx_word'[^>]*>([\s\S]*?)<\/span>/g)]
      .map((word) => decodeEntities(word[1]!.replace(/<[^>]+>/g, "")).trim())
      .filter((word) => word !== "")
    const text = words.join(" ")
    const bbox = /bbox (-?\d+) (-?\d+) (-?\d+) (-?\d+)/.exec(title)
    if (text === "" || bbox === null) continue
    const box = [Number(bbox[1]), Number(bbox[2]), Number(bbox[3]), Number(bbox[4])] as const
    // `baseline slope offset`: the baseline's offset from the box's bottom, at its left edge.
    const offset = Number(/baseline -?[\d.]+ (-?[\d.]+)/.exec(title)?.[1] ?? 0)
    const size = Number(/x_size ([\d.]+)/.exec(title)?.[1] ?? box[3] - box[1])
    lines.push({ text, box, baseline: box[3] + offset, size })
  }
  return lines
}

/**
 * A scanned image as greyscale, from the pixels pdf.js decoded: 1 bit a pixel (`kind` 1), RGB (2) or RGBA (3), or
 * an image mask's bits. A page is mostly paper, so an image that comes out mostly dark is inverted: masks and some
 * scans store ink as 1.
 */
export function grey(image: {
  readonly width: number
  readonly height: number
  readonly kind?: number
  readonly data: Uint8Array | Uint8ClampedArray
}): Image {
  const { width, height, kind, data } = image
  const out = new Uint8Array(width * height)
  if (kind === 2 || kind === 3) {
    const step = kind === 2 ? 3 : 4
    for (let at = 0; at < width * height; at++)
      out[at] = (data[at * step]! * 299 + data[at * step + 1]! * 587 + data[at * step + 2]! * 114) / 1000
  } else {
    const row = (width + 7) >> 3
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) out[y * width + x] = (data[y * row + (x >> 3)]! >> (7 - (x & 7))) & 1 ? 255 : 0
  }
  let sum = 0
  for (let at = 0; at < out.length; at += 97) sum += out[at]!
  if (sum / Math.ceil(out.length / 97) < 128) for (let at = 0; at < out.length; at++) out[at] = 255 - out[at]!
  return { width, height, data: out }
}
