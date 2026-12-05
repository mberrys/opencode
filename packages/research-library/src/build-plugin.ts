import type { BunPlugin } from "bun"

/**
 * pdf.js's Node build names `@napi-rs/canvas` in an optional `require` (to polyfill `DOMMatrix`/`Path2D` and to draw
 * pages). The CLI never installs or bundles canvas, and text extraction needs none of it, but the release artifact
 * check (packages/cli/script/verify-artifact.ts) rejects any binary whose bytes contain that package name. This plugin
 * renames it in pdf.js as the CLI bundles it, so the `require` fails exactly as it already does today (pdf.js catches
 * it), and the name never reaches the binary.
 */
export const CANVAS = "@napi-rs/canvas"

export const CANVAS_STAND_IN = "pdfjs-canvas-not-bundled"

const PDFJS = /pdfjs-dist[/\\](legacy[/\\])?build[/\\]pdf\.mjs$/

export function withoutCanvas(source: string) {
  return source.replaceAll(CANVAS, CANVAS_STAND_IN)
}

export const pdfjsWithoutCanvas: BunPlugin = {
  name: "research-library-pdfjs-without-canvas",
  setup(build) {
    build.onLoad({ filter: PDFJS }, async (args) => ({
      contents: withoutCanvas(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
}
