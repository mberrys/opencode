import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { CANVAS, CANVAS_STAND_IN, pdfjsWithoutCanvas } from "../src/build-plugin"

test("a bundle of pdf.js keeps no trace of the canvas package", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pdfjs-bundle-"))

  try {
    // The entry imports pdf.js by its resolved path, since the temporary folder has no node_modules.
    const pdfjs = Bun.resolveSync("pdfjs-dist/legacy/build/pdf.mjs", import.meta.dir)
    const entry = path.join(dir, "entry.ts")
    await Bun.write(entry, `export { getDocument } from ${JSON.stringify(pdfjs)}\n`)
    const source = await Bun.file(pdfjs).text()
    // Without the plugin the name is there, so this test would catch a pdf.js that moved it.
    expect(source).toContain(CANVAS)
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      plugins: [pdfjsWithoutCanvas],
    })
    expect(result.success).toBe(true)
    const output = (await Promise.all(result.outputs.map((file) => file.text()))).join("\n")
    expect(output).not.toContain(CANVAS)
    expect(output).toContain(CANVAS_STAND_IN)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
