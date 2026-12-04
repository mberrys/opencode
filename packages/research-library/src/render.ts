export * as Render from "./render.js"

/**
 * Renders a page that only shows its content after JavaScript runs, so its citation tags and PDF links can be read.
 * The browser runs inside the library: what it renders is stored and searched like any other copy, and never goes
 * to the model whole.
 */

export interface Rendered {
  /** The URL the page ended on. */
  readonly url: URL
  readonly html: string
}

/**
 * Renders `url` and answers its HTML after scripts ran. Every request the page makes, its own and each script's,
 * image's or frame's, is asked of `allow` first and aborted when refused.
 */
export type Renderer = (url: URL, allow: (url: URL) => boolean | Promise<boolean>) => Promise<Rendered>

export class RenderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RenderError"
  }
}

/** Requests a rendered page has no use for. Skipping them keeps a render fast and quiet. */
const SKIPPED = new Set(["image", "media", "font", "stylesheet"])

const TIMEOUT_MS = 30_000

/**
 * A headless Chromium driven by playwright-core. It uses a Chromium playwright installed, else the system's Chrome
 * or Edge; with none of them it refuses, and the page is stored as it was served.
 */
export const chromium: Renderer = async (url, allow) => {
  const { chromium } = await import("playwright-core").catch(() => {
    throw new RenderError("playwright-core is not installed, so pages that need JavaScript cannot be rendered")
  })
  const browser = await launch(chromium)
  try {
    const context = await browser.newContext({ userAgent: "opencode-research/1 (rendering)", javaScriptEnabled: true })
    const page = await context.newPage()
    await page.route("**/*", async (route) => {
      const request = route.request()
      if (SKIPPED.has(request.resourceType())) return route.abort()
      const target = new URL(request.url())
      if (target.protocol !== "http:" && target.protocol !== "https:") return route.abort()
      return (await Promise.resolve(allow(target)).catch(() => false)) ? route.continue() : route.abort()
    })
    if (!(await allow(url))) throw new RenderError(`rendering ${url.href} is not allowed`)
    const response = await page.goto(url.href, { waitUntil: "networkidle", timeout: TIMEOUT_MS })
    if (response !== null && !response.ok())
      throw new RenderError(`rendering ${url.href} returned ${response.status()}`)
    return { url: new URL(page.url()), html: await page.content() }
  } finally {
    await browser.close()
  }
}

type Chromium = typeof import("playwright-core").chromium

async function launch(chromium: Chromium) {
  const tried: string[] = []
  for (const channel of [undefined, "chrome", "msedge"] as const) {
    try {
      return await chromium.launch({ headless: true, ...(channel === undefined ? {} : { channel }) })
    } catch (error) {
      tried.push(
        `${channel ?? "playwright's chromium"}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
      )
    }
  }
  throw new RenderError(`no browser could be started to render the page (${tried.join("; ")})`)
}

/**
 * Whether a served page is likely an empty shell its scripts fill in: almost no visible text, or a notice that
 * JavaScript is needed.
 */
export function needsScripts(html: string) {
  if (/<noscript\b[^>]*>[\s\S]*?(enable|requires?|turn on)[\s\S]*?javascript/i.test(html)) return true
  const visible = html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
  return visible.length < 400
}
