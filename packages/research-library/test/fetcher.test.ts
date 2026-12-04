import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Extract } from "../src/extract.js"
import { Fetch } from "../src/fetch.js"
import { Polite } from "../src/polite.js"
import { Render } from "../src/render.js"
import { Resolve } from "../src/resolve.js"
import { PAPER as PDF } from "./fixture/pdf.js"

setDefaultTimeout(30_000)

const TAGS = [
  '<meta name="citation_title" content="Union decline and wage inequality">',
  '<meta name="citation_author" content="Western, Bruce">',
  '<meta name="citation_doi" content="10.1093/sf/soaa001">',
].join("")

const WORK = {
  title: ["Union decline and wage inequality"],
  author: [{ family: "Western", given: "Bruce" }],
  DOI: "10.1093/sf/soaa001",
  type: "journal-article",
  abstract: "<jats:p>Union decline explains about a fifth of the rise.</jats:p>",
}

const hits: string[] = []

// A local server plays the journal platforms, OpenAlex and Crossref, so every hop goes through real HTTP.
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request): Response {
    const url = new URL(request.url)
    hits.push(url.pathname)
    const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
    const pdf = (type = "application/pdf") =>
      new Response(new Blob([new Uint8Array(PDF)]), { headers: { "content-type": type } })
    const long = "<p>" + "An abstract that is long enough to read as a real page. ".repeat(12) + "</p>"
    switch (url.pathname) {
      case "/landing":
        return html(
          `<html><head>${TAGS}<meta name="citation_pdf_url" content="/files/paper.pdf"></head><body>${long}</body></html>`,
        )
      case "/files/paper.pdf":
        return pdf()
      case "/octet.pdf":
        return pdf("application/octet-stream")
      case "/ojs/index.php/j/article/view/5":
        return html(
          `<html><head>${TAGS}</head><body>${long}<a class="obj_galley_link pdf" href="/ojs/index.php/j/article/view/5/7">PDF</a></body></html>`,
        )
      case "/ojs/index.php/j/article/download/5/7":
        return pdf()
      case "/viewer":
        return html(
          `<html><head>${TAGS}<meta name="citation_pdf_url" content="/viewer/frame"></head><body>${long}</body></html>`,
        )
      case "/viewer/frame":
        return html(`<html><body><a href="/viewer/real.pdf">Download PDF</a></body></html>`)
      case "/viewer/real.pdf":
        return pdf()
      case "/closed":
        return html(`<html><head>${TAGS}</head><body>${long}</body></html>`)
      case "/shell":
        return html(
          `<html><head><title>Loading</title></head><body><div id="app"></div><noscript>Please enable JavaScript.</noscript></body></html>`,
        )
      case "/private/paper":
        return html(`<html><head>${TAGS}</head><body>${long}</body></html>`)
      case "/robots.txt":
        return new Response("User-agent: *\nDisallow: /private/\nCrawl-delay: 2\n", {
          headers: { "content-type": "text/plain" },
        })
      case "/works/10.1093%2Fsf%2Fsoaa001":
        return Response.json({ message: WORK })
      case "/openalex/doi:10.1093%2Fsf%2Fsoaa001":
        return Response.json({
          best_oa_location: { pdf_url: `${origin}/oa/paper.pdf`, landing_page_url: `${origin}/landing`, is_oa: true },
          locations: [],
        })
      case "/oa/paper.pdf":
        return pdf()
    }
    return new Response("not found", { status: 404 })
  },
})
const origin: string = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
  hits.splice(0)
})

function library() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-fetcher-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return store
}

const agent = (overrides: Partial<Add.Options> = {}): Add.Options => ({
  program: "research@2.3.0",
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
  crossref: `${origin}/works/`,
  openalex: `${origin}/openalex/`,
  polite: Polite.none,
  render: false,
  allow: (url) => url.origin === origin,
  ...overrides,
})

describe("finding the PDF behind a landing page", () => {
  test("follows citation_pdf_url, stores the PDF, and cites from the page's own tags", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/landing` }, agent())
    expect(added.status).toBe("added")
    const graph = store.graph()
    const copy = graph.get(added.copy!, "copy")
    expect(copy.body.mediaType).toBe(Extract.PDF_MIME)
    expect(copy.body.retrieved.from).toBe(`${origin}/files/paper.pdf`)
    const source = graph.get(added.source, "source")
    expect(source.body.type).toBe("document")
    expect(source.body.identifiers).toEqual([
      { scheme: "doi", value: "10.1093/sf/soaa001" },
      { scheme: "url", value: `${origin}/landing` },
    ])
    // The title was measured on the landing page, whose bytes are stored as the answer it came from.
    const title = source.body.fields.title
    expect(title.value).toBe("Union decline and wage inequality")
    expect(title.origin).toMatchObject({ by: "service", service: "landing-page" })
    const page = title.origin.by === "service" ? store.readBlob(title.origin.response as Canonical.Digest) : undefined
    expect(new TextDecoder().decode(page)).toContain("citation_pdf_url")
    expect(added.notes.join("\n")).toContain("citation_pdf_url")
    expect(store.verify().ok).toBe(true)
  })

  test("an OJS article page leads through its PDF galley to the galley's download", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/ojs/index.php/j/article/view/5` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(
      `${origin}/ojs/index.php/j/article/download/5/7`,
    )
  })

  test("a viewer page between the landing page and the PDF is looked through", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/viewer` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/viewer/real.pdf`)
  })

  test("a PDF the server does not call one is still read as a PDF", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/octet.pdf` }, agent())
    expect(added.status).toBe("added")
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.PDF_MIME)
  })

  test("a page with no PDF of its own gets OpenAlex's open-access copy for its DOI", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/closed` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/oa/paper.pdf`)
    expect(added.notes.join("\n")).toContain("OpenAlex's best open-access PDF")
  })

  test("a page with no PDF anywhere is stored itself, and says so", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/closed` }, agent({ openalex: `${origin}/nothing/` }))
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
    expect(added.notes.at(-1)).toContain("the page itself is stored")
  })

  test("a page that needs JavaScript is rendered, and the PDF the rendered page names is fetched", async () => {
    const store = library()
    const rendered: string[] = []
    const render: Render.Renderer = async (url, allow) => {
      expect(await allow(url)).toBe(true)
      rendered.push(url.href)
      return { url, html: `<html><head>${TAGS}<meta name="citation_pdf_url" content="/files/paper.pdf"></head></html>` }
    }
    const added = await Add.add(store, { url: `${origin}/shell` }, agent({ render }))
    expect(rendered).toEqual([`${origin}/shell`])
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/files/paper.pdf`)
    expect(added.notes.join("\n")).toContain("rendered with JavaScript")
  })

  test("a render that fails leaves the page as served, with the reason", async () => {
    const store = library()
    const render: Render.Renderer = async () => {
      throw new Render.RenderError("no browser")
    }
    const added = await Add.add(store, { url: `${origin}/shell` }, agent({ render }))
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
    expect(added.notes.join("\n")).toContain("could not be rendered: no browser")
  })

  test("a candidate the caller refuses is never fetched", async () => {
    const store = library()
    const added = await Add.add(
      store,
      { url: `${origin}/landing` },
      agent({ allow: (url) => url.origin === origin && !url.pathname.endsWith(".pdf") }),
    )
    expect(hits).not.toContain("/files/paper.pdf")
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
  })
})

describe("adding by DOI", () => {
  test("stores the open-access PDF OpenAlex names, and cites from Crossref", async () => {
    const store = library()
    const added = await Add.add(store, { doi: "10.1093/sf/soaa001" }, agent())
    expect(added.status).toBe("added")
    const graph = store.graph()
    const copy = graph.get(added.copy!, "copy")
    expect(copy.body.content).toBe("full-text")
    expect(copy.body.retrieved.from).toBe(`${origin}/oa/paper.pdf`)
    expect(graph.get(added.source, "source").body.fields.title.origin).toMatchObject({ service: "crossref" })
  })
})

describe("robots.txt and the gap between requests", () => {
  test("a path robots.txt disallows is refused, and nothing is written", async () => {
    const store = library()
    const polite = Polite.web()
    const refused = await Add.add(store, { url: `${origin}/private/paper` }, agent({ polite })).catch(
      (error: unknown) => error,
    )
    expect((refused as Fetch.FetchError).code).toBe("robots")
    expect(store.head()).toBeUndefined()
    expect(hits).toEqual(["/robots.txt"])
  })

  test("requests to one host wait for its Crawl-delay; robots.txt is read once", async () => {
    let clock = 0
    const slept: number[] = []
    let reads = 0
    const polite = Polite.make({
      robots: async () => {
        reads++
        return "User-agent: *\nCrawl-delay: 2\n"
      },
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
        clock += ms
      },
    })
    const url = new URL("https://example.org/a")
    expect(await polite.admit(url)).toBe(true)
    expect(await polite.admit(url)).toBe(true)
    expect(await polite.admit(new URL("https://other.example/a"))).toBe(true)
    expect(slept).toEqual([2_000])
    expect(reads).toBe(2)
  })

  test("rules follow RFC 9309: the named group wins, the longest match wins, allow wins a tie", () => {
    const rules = Polite.parse(
      [
        "User-agent: *",
        "Disallow: /",
        "",
        "User-agent: opencode-research",
        "User-agent: other-bot",
        "Disallow: /papers/",
        "Allow: /papers/open/",
        "Disallow: /*.cgi$",
      ].join("\n"),
      Polite.AGENT,
    )
    expect(Polite.allows(rules, "/")).toBe(true)
    expect(Polite.allows(rules, "/papers/x")).toBe(false)
    expect(Polite.allows(rules, "/papers/open/x")).toBe(true)
    expect(Polite.allows(rules, "/search.cgi")).toBe(false)
    expect(Polite.allows(rules, "/search.cgi?q=1")).toBe(true)
    expect(Polite.allows(Polite.parse("User-agent: *\nDisallow: /\n", Polite.AGENT), "/robots.txt")).toBe(true)
  })
})

describe("platforms known by their URLs", () => {
  test("arXiv, bioRxiv and OJS viewers map to their PDFs", () => {
    const of = (url: string) => Resolve.platform(new URL(url)).map((each) => each.url.href)
    expect(of("https://arxiv.org/abs/2401.01234v2")).toEqual(["https://arxiv.org/pdf/2401.01234v2"])
    expect(of("https://arxiv.org/abs/hep-th/9901001")).toEqual(["https://arxiv.org/pdf/hep-th/9901001"])
    expect(of("https://www.biorxiv.org/content/10.1101/2024.01.02.123456v1")).toEqual([
      "https://www.biorxiv.org/content/10.1101/2024.01.02.123456v1.full.pdf",
    ])
    expect(of("https://journal.example/index.php/igj/article/view/4251/3120")).toEqual([
      "https://journal.example/index.php/igj/article/download/4251/3120",
    ])
    expect(of("https://example.org/paper")).toEqual([])
  })

  test("an archive.org item gives its OCRed PDF before an original", () => {
    expect(Resolve.archiveItem(new URL("https://archive.org/details/bls_320/page/n5"))).toBe("bls_320")
    const metadata = JSON.stringify({
      files: [
        { name: "bls 320.pdf", source: "original", format: "Image Container PDF" },
        { name: "bls_320_text.pdf", source: "derivative", format: "Text PDF" },
        { name: "bls_320.djvu", source: "derivative", format: "DjVu" },
      ],
    })
    expect(Resolve.archivePdf("bls_320", metadata)?.url.href).toBe(
      "https://archive.org/download/bls_320/bls_320_text.pdf",
    )
    expect(
      Resolve.archivePdf("x", JSON.stringify({ files: [{ name: "a b.pdf", source: "original" }] }))?.url.href,
    ).toBe("https://archive.org/download/x/a%20b.pdf")
  })

  test("a page names its PDF in its tags first, then its links, and at most four are tried", () => {
    const links = Array.from({ length: 6 }, (_, index) => `<a href="/s${index}.pdf">supplement</a>`).join("")
    const html = `<head><meta name="citation_pdf_url" content="https://x.example/main.pdf?a=1&amp;b=2"><link rel="alternate" type="application/pdf" href="/alt.pdf"></head>${links}`
    const found = Resolve.candidates(html, new URL("https://x.example/article"))
    expect(found.map((each) => each.url.href)).toEqual([
      "https://x.example/main.pdf?a=1&b=2",
      "https://x.example/alt.pdf",
      "https://x.example/s0.pdf",
      "https://x.example/s1.pdf",
    ])
  })

  test("a served page that is an empty shell is told from a real one", () => {
    expect(Render.needsScripts('<body><div id="root"></div></body>')).toBe(true)
    expect(
      Render.needsScripts("<body><noscript>This site requires JavaScript.</noscript>" + "<p>x</p>".repeat(200)),
    ).toBe(true)
    expect(Render.needsScripts("<body>" + "<p>Real text of an article page.</p>".repeat(30) + "</body>")).toBe(false)
  })
})
