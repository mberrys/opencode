import { describe, expect, test } from "bun:test"
import { Pdf } from "../src/pdf.js"
import { Tree } from "../src/tree.js"
import { PAPER, makePdf, type Drawn } from "./fixture/pdf.js"

describe("reading a PDF's text layer", () => {
  test("finds headings, joins hyphenated lines, and leaves out running heads and page numbers", async () => {
    const read = await Pdf.blocks(PAPER)
    expect(read.pages).toBe(3)
    expect(read.dropped).toBe(6)
    expect(read.blocks.map((block) => [block.kind, block.text])).toEqual([
      ["heading", "Union decline and wage inequality"],
      ["heading", "1 Introduction"],
      [
        "paragraph",
        "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
      ],
      [
        "paragraph",
        "Some argue unions mattered little and that the decline was slow. They point to trade instead, and to technology.",
      ],
      ["heading", "References"],
      ["paragraph", "[1] Western, B. and Rosenfeld, J. (2011). Unions, norms, and the rise in US wage inequality."],
      ["paragraph", "[2] Card, D. (2001). The effect of unions on wage inequality."],
      ["heading", "Appendix A"],
      ["paragraph", "Appendix text."],
    ])
  })

  test("keeps each line's page and box, in byte offsets once the tree is built", async () => {
    const { tree, text } = Tree.build((await Pdf.blocks(PAPER)).blocks)
    const bytes = new TextEncoder().encode(text)
    expect(tree.layout?.length).toBeGreaterThan(0)
    for (const placed of tree.layout ?? []) expect(placed.end).toBeLessThanOrEqual(bytes.length)
    const spanning = tree.nodes.find((node) => node.kind === "sentence" && node.text.startsWith("They point to"))!
    expect(Tree.pageAt(tree, spanning.start)).toBe(1)
    // The sentence runs onto page 2; a fragment names the page it starts on, with that page's lines.
    const placement = Tree.placement(tree, spanning.start, spanning.end)
    expect(placement).not.toBe("none")
    if (placement === "none") return
    expect(placement.number).toBe(1)
    expect(placement.boxes).toHaveLength(1)
    expect(placement.boxes[0]![1]).toBe(556)
    const references = tree.nodes.filter((node) => node.kind === "reference")
    expect(references.map((node) => node.text.slice(0, 3))).toEqual(["[1]", "[2]"])
  })

  test("a PDF with no text layer yields no blocks, and a broken one is refused", async () => {
    expect((await Pdf.blocks(makePdf([[]]))).blocks).toEqual([])
    expect(Pdf.blocks(new TextEncoder().encode("%PDF-1.7 bytes"))).rejects.toThrow()
  })
})

describe("reading order and words across lines", () => {
  const body = (y: number, text: string): Drawn => ({ size: 11, x: 72, y, text })
  const note = (y: number, text: string): Drawn => ({ size: 8, x: 72, y, text })
  const heads = (page: number): Drawn[] => [
    { size: 9, x: 72, y: 760, text: page % 2 ? "Journal of Tests 4 (2020)" : "Author: A Paper About Things" },
    { size: 9, x: 300, y: 40, text: String(page) },
  ]

  test("reads a sentence straight across a page break, with that page's footnotes after its paragraph", async () => {
    const read = await Pdf.blocks(
      makePdf([
        [
          ...heads(1),
          body(700, "The first page of the paper has enough body text to set the size"),
          body(686, "of the body. A sentence runs to the foot of the page and goes"),
          note(100, "1 A footnote that belongs to this page, set in small type."),
        ],
        [
          ...heads(2),
          body(700, "on to the next page, where it ends. A new sentence follows it."),
          body(686, "Then more."),
        ],
        [...heads(3), body(700, "A third page keeps the running heads repeating on enough pages.")],
        [...heads(4), body(700, "A fourth page has its own text and the left running head again.")],
        [...heads(5), body(700, "A fifth page, so that each running head is on three pages.")],
        [...heads(6), body(700, "A sixth page, the last one.")],
      ]),
    )
    const texts = read.blocks.map((block) => block.text)
    expect(texts.join("\n")).toContain("the foot of the page and goes on to the next page, where it ends.")
    expect(texts).toContain("1 A footnote that belongs to this page, set in small type.")
    expect(texts.indexOf("1 A footnote that belongs to this page, set in small type.")).toBeGreaterThan(0)
    expect(texts.join("\n")).not.toContain("Journal of Tests")
    expect(texts.join("\n")).not.toContain("Author: A Paper")
  })

  test("keeps a hyphen before a capital and in a compound the document hyphenates elsewhere", async () => {
    const read = await Pdf.blocks(
      makePdf([
        [
          body(700, "Counter-history is a theme here, and the post-"),
          body(686, "Marxist reading of counter-"),
          body(672, "history differs from a compu-"),
          body(658, "tation of the record, which is long."),
        ],
      ]),
    )
    expect(read.blocks.map((block) => block.text).join(" ")).toBe(
      "Counter-history is a theme here, and the post-Marxist reading of counter-history differs from a computation of the record, which is long.",
    )
  })
})
