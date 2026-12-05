export * as Add from "./add.js"

import { Canonical, Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import path from "node:path"
import { Extract } from "./extract.js"
import { Fetch } from "./fetch.js"
import { Metadata } from "./metadata.js"
import { Pdf } from "./pdf.js"
import { Polite } from "./polite.js"
import { Receipt } from "./receipt.js"
import { Render } from "./render.js"
import { Resolve } from "./resolve.js"
import { Tree } from "./tree.js"

export interface Input {
  readonly file?: string
  readonly url?: string
  readonly doi?: string
  /** A title the caller proposes. It is recorded as the initiator's own metadata, never as a measured field. */
  readonly title?: string
}

export interface Options extends Receipt.Actor {
  /** Asked before every request, redirects included. Permissions belong to the caller, not the library. */
  readonly allow: Fetch.Options["allow"]
  readonly fetch?: typeof fetch
  readonly maxBytes?: number
  /** Crossref's works endpoint, such as a mirror's. */
  readonly crossref?: string
  /** OpenAlex's works endpoint, asked for a DOI's open-access PDF. */
  readonly openalex?: string
  /** DataCite's CSL endpoint, asked for an arXiv preprint's citation. */
  readonly datacite?: string
  /** robots.txt and the gap between requests to a host. The process's shared rules unless given. */
  readonly polite?: Polite.Polite
  /** Renders a page that needs JavaScript before its PDF is looked for; false never renders. Headless Chromium unless given. */
  readonly render?: Render.Renderer | false
  /** How a researcher's title was confirmed. An agent's title is a judgment and needs none. */
  readonly attestation?: { readonly level: "tty" | "tui-gesture" | "unattested"; readonly surface: string }
}

/**
 * `added`: a source with a full-text copy and its text. `abstract-only`: the copy is an abstract. `metadata-only`: no
 * copy could be had. `no-text`: the copy is stored but no text was extracted (a scanned PDF, until OCR is built). `existing`: these bytes
 * were already in the library, and their source is returned.
 */
export type Status = "added" | "abstract-only" | "metadata-only" | "no-text" | "existing"

export interface Added {
  readonly status: Status
  readonly source: Ref.Exact
  readonly copy?: Ref.Exact
  readonly representation?: Ref.Exact
  readonly receipt: Ref.Exact
  readonly seq: number
  readonly notes: readonly string[]
}

export const TOOL = "library.add"
export const VERSION = "1"
export const CROSSREF = "https://api.crossref.org/works/"

interface Draft {
  readonly type: string
  readonly identifiers: readonly { readonly scheme: string; readonly value: string }[]
  /** Fields measured from the copy itself, and fields a service answered with. */
  readonly page: Metadata.Fields
  /** Fields the work's landing page gave when the copy is the PDF it led to, with the page's bytes. */
  readonly landing?: { readonly fields: Metadata.Fields; readonly response: Uint8Array }
  /** Fields a citation service answered with: Crossref unless named otherwise. */
  readonly service?: { readonly name?: string; readonly fields: Metadata.Fields; readonly response: Uint8Array }
  readonly copy?: {
    readonly bytes: Uint8Array
    readonly mediaType: string
    readonly content: "full-text" | "abstract"
    readonly from: string
  }
  readonly notes: readonly string[]
}

/**
 * Acquires one work into the library and commits, with the receipt of the call, a source, a copy of its bytes and
 * the text extracted from them, as far as each could be had. Identical bytes resolve to the source that already
 * holds them.
 */
export async function add(store: Store.Store, input: Input, given: Options): Promise<Added> {
  const options = { ...given, polite: given.polite ?? Polite.shared }
  const started = Receipt.now(options)
  const known = held(store, input)
  if (known !== undefined) return commitHeld(store, input, options, started, known)
  return commit(store, input, options, started, await acquire(input, options))
}

/** One work of a batch: what was added, or why it could not be. */
export type Outcome = ({ readonly ok: true } & Added) | { readonly ok: false; readonly error: string }

/** How many works of a batch are fetched at once. Requests to one site still wait their turn. */
export const CONCURRENCY = 6

/**
 * Adds several works. They are fetched at once, `CONCURRENCY` at a time, so works on different sites do not wait
 * for each other, while the shared guest rules keep each site's gap; they are committed one at a time, in order, each
 * with its own receipt. One work failing never stops the others.
 */
export async function addMany(store: Store.Store, inputs: readonly Input[], given: Options): Promise<Outcome[]> {
  const options = { ...given, polite: given.polite ?? Polite.shared }
  const optionsOf = (index: number): Options =>
    options.key === undefined ? options : { ...options, key: `${options.key}#${index}` }
  let queue: Promise<unknown> = Promise.resolve()
  // Commits run in input order: each waits for the one before it, so the library never sees two at once.
  const serial = <T>(work: () => Promise<T>) => {
    const next = queue.then(work, work)
    queue = next.catch(() => undefined)
    return next
  }
  const fail = (error: unknown): Outcome => ({ ok: false, error: message(error) })
  const results: Promise<Outcome>[] = []
  let running = 0
  const waiting: (() => void)[] = []
  const slot = async () => {
    if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve))
    running += 1
  }
  const free = () => {
    running -= 1
    waiting.shift()?.()
  }
  for (const [index, input] of inputs.entries()) {
    const each = optionsOf(index)
    const started = Receipt.now(each)
    const acquired = (async () => {
      await slot()
      try {
        // A work already held is answered without fetching; whether it is, is read when its turn to commit comes.
        return held(store, input) !== undefined ? undefined : await acquire(input, each)
      } finally {
        free()
      }
    })().then(
      (draft) => ({ ok: true as const, draft }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    // Queued now, in input order, so a later input whose fetch finishes first still commits after this one.
    results.push(
      serial(async () => {
        const fetched = await acquired
        if (!fetched.ok) return fail(fetched.error)
        const draft = fetched.draft
        const known = held(store, input)
        if (known !== undefined) return { ok: true as const, ...(await commitHeld(store, input, each, started, known)) }
        if (draft === undefined) return { ok: true as const, ...(await add(store, input, each)) }
        return { ok: true as const, ...(await commit(store, input, each, started, draft)) }
      }).catch(fail),
    )
  }
  return Promise.all(results)
}

interface Held {
  readonly source: Ref.Exact
  readonly copy: Ref.Exact
}

/**
 * The work the library already holds under the DOI or URL asked for, with a full-text copy whose text was extracted.
 * Such a work is not fetched again. A work held only as an abstract or without text is fetched, since a fuller copy
 * may be had now.
 */
export function held(store: Store.Store, input: Input): Held | undefined {
  if (input.file !== undefined) return undefined
  const wanted = keysOf(input)
  if (wanted.size === 0) return undefined
  const graph = store.graph()
  if (graph.lastSeq === 0) return undefined
  for (const entry of graph.ofKind("source")) {
    if (!graph.isHead(entry) || entry.revision.kind !== "source") continue
    const matched = entry.revision.body.identifiers.some((each) => wanted.has(keyOf(each.scheme, each.value)))
    if (!matched) continue
    for (const referrer of graph.referrers(entry.revision.objectId)) {
      const copy = referrer.revision
      if (copy.kind !== "copy" || !graph.isHead(referrer)) continue
      if (copy.body.content !== "full-text" || !hasText(graph, copy)) continue
      return { source: ResearchRecord.refOf(entry.revision), copy: ResearchRecord.refOf(copy) }
    }
  }
  return undefined
}

function keysOf(input: Input) {
  const keys = new Set<string>()
  if (input.doi !== undefined) keys.add(keyOf("doi", input.doi))
  if (input.url !== undefined && URL.canParse(input.url)) {
    const url = new URL(input.url)
    keys.add(keyOf("url", url.href))
    const doi = Resolve.doiOf(url)
    if (doi !== undefined) keys.add(keyOf("doi", doi))
  }
  return keys
}

function keyOf(scheme: string, value: string) {
  if (scheme === "doi")
    return `doi:${value
      .trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
      .toLowerCase()}`
  return `${scheme}:${value.trim()}`
}

async function commitHeld(store: Store.Store, input: Input, options: Options, started: string, known: Held) {
  const output = { status: "existing" as const, source: known.source, copy: known.copy }
  const metadata =
    input.title === undefined ? [] : [title(store, options, store.graph().get(known.source, "source"), input.title)]
  const written = Receipt.commit(store, options, started, tool(input, output), metadata)
  return {
    ...output,
    receipt: written.receipt,
    seq: written.seq,
    notes: ["the library already holds this work's full text, so it was not fetched again"],
  }
}

async function commit(store: Store.Store, input: Input, options: Options, started: string, draft: Draft) {
  const copyBytes = draft.copy?.bytes
  const existing = copyBytes === undefined ? undefined : store.copiesOf(Canonical.blobDigest(copyBytes)).at(0)
  if (existing !== undefined) {
    const graph = store.graph()
    // A copy stored before its format could be read (a PDF before PDFs were) gets its text now; nothing else changes.
    const copy = graph.get(existing.copy, "copy")
    const extracted = hasText(graph, copy) ? undefined : represent(store, options, copy, await extract(draft))
    const representation = extracted?.representation
    const output = {
      status: "existing" as const,
      source: existing.source,
      copy: existing.copy,
      ...(representation === undefined ? {} : { representation: ResearchRecord.refOf(representation) }),
    }
    // A proposed title still counts: it is recorded against the source that already holds the bytes.
    const metadata =
      input.title === undefined ? [] : [title(store, options, graph.get(existing.source, "source"), input.title)]
    const written = Receipt.commit(store, options, started, tool(input, output), [
      ...(representation === undefined ? [] : [representation]),
      ...metadata,
    ])
    return {
      ...output,
      receipt: written.receipt,
      seq: written.seq,
      notes: [
        "these bytes were already in the library",
        ...(representation === undefined ? [] : ["their text had not been extracted, and now is"]),
        ...(extracted?.notes ?? []),
      ],
    }
  }
  const revisions = build(store, input, options, draft, await extract(draft))
  const output = {
    status: revisions.status,
    source: ResearchRecord.refOf(revisions.source),
    ...(revisions.copy === undefined ? {} : { copy: ResearchRecord.refOf(revisions.copy) }),
    ...(revisions.representation === undefined
      ? {}
      : { representation: ResearchRecord.refOf(revisions.representation) }),
  }
  const written = Receipt.commit(store, options, started, tool(input, output), revisions.all)
  return { ...output, receipt: written.receipt, seq: written.seq, notes: [...draft.notes, ...revisions.notes] }
}

/** The file's media type from its extension. */
export function mediaTypeOf(file: string) {
  const extension = path.extname(file).toLowerCase()
  if (extension === ".pdf") return Extract.PDF_MIME
  if (extension === ".html" || extension === ".htm") return Extract.HTML_MIME
  if (extension === ".md" || extension === ".markdown") return Extract.MARKDOWN_MIME
  return Extract.TEXT_MIME
}

async function acquire(input: Input, options: Options): Promise<Draft> {
  if (input.file !== undefined) return fromFile(input.file, input, options)
  if (input.url !== undefined) return fromUrl(input.url, input, options)
  if (input.doi !== undefined) return fromDoi(input.doi, options)
  throw new Error("give a file, a url or a doi")
}

async function fromFile(file: string, input: Input, options: Options): Promise<Draft> {
  const limit = options.maxBytes ?? Fetch.MAX_BYTES
  const size = Bun.file(file).size
  if (size > limit) throw new Error(`${file} is ${size} bytes; the limit is ${limit}`)
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
  const mediaType = mediaTypeOf(file)
  // A file is still added when Crossref cannot be reached; its own metadata is used instead.
  const service = input.doi === undefined ? undefined : await crossref(input.doi, options).catch(() => undefined)
  const found =
    mediaType === Extract.HTML_MIME ? Metadata.ofPage(Metadata.page(new TextDecoder().decode(bytes))) : undefined
  return {
    type: service?.work.type ?? found?.type ?? "document",
    identifiers: identifiers({ doi: input.doi ?? stringField(found?.fields.DOI) }),
    page: found?.fields ?? {},
    ...(service === undefined ? {} : { service: { fields: service.work.fields, response: service.response } }),
    copy: { bytes, mediaType, content: "full-text", from: "file" },
    notes:
      input.doi !== undefined && service === undefined
        ? [`Crossref did not answer for ${input.doi}; the citation uses the file's own metadata`]
        : [],
  }
}

export const DATACITE = "https://api.datacite.org/dois/application/vnd.citationstyles.csl+json/"

async function fromUrl(url: string, input: Input, options: Options): Promise<Draft> {
  const known = URL.canParse(url) ? Resolve.direct(new URL(url)) : undefined
  const skipped = known === undefined ? undefined : await directly(new URL(url), known, options)
  if (skipped !== undefined && "draft" in skipped) return skipped.draft
  const fetched = await Fetch.get(url, options)
  const redirected = fetched.url.href === new URL(url).href ? [] : [`${url} redirected to ${fetched.url.href}`]
  const mediaType = mediaTypeOfResponse(fetched)
  if (mediaType !== Extract.HTML_MIME)
    return {
      type: mediaType === Extract.PDF_MIME ? "document" : "webpage",
      identifiers: identifiers({ url: fetched.url.href, doi: input.doi }),
      page: {},
      copy: { bytes: fetched.bytes, mediaType, content: "full-text", from: fetched.url.href },
      notes: redirected,
    }
  const landing = await follow(fetched, options, input.doi, skipped?.notes ?? [])
  const found = Metadata.ofPage(Metadata.page(landing.html, landing.url.href), true)
  const doi = input.doi ?? stringField(found.fields.DOI)
  if (landing.pdf === undefined)
    return {
      type: found.type,
      identifiers: identifiers({ url: landing.url.href, doi }),
      page: found.fields,
      copy: { bytes: landing.bytes, mediaType, content: "full-text", from: landing.url.href },
      notes: [...redirected, ...landing.notes],
    }
  // The copy is the PDF; what the page said about the work is kept as the page's answer, with the page's bytes.
  // A PDF is a document, not a web page, unless the page names the journal it is in.
  return {
    type: Metadata.ofPage(Metadata.page(landing.html, landing.url.href)).type,
    identifiers: identifiers({ url: landing.url.href, doi }),
    page: {},
    ...(Object.keys(found.fields).length === 0 ? {} : { landing: { fields: found.fields, response: landing.bytes } }),
    copy: { bytes: landing.pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: landing.pdf.url.href },
    notes: [...redirected, ...landing.notes],
  }
}

/**
 * A preprint whose PDF and DOI its URL names: the PDF and the citation are fetched at once, from different hosts, and
 * the page is never fetched. Answers notes instead of a draft when either cannot be had, and the page is read as usual.
 */
async function directly(
  url: URL,
  known: Resolve.Direct,
  options: Options,
): Promise<{ readonly draft: Draft } | { readonly notes: readonly string[] }> {
  const citation: Promise<Cited | undefined> =
    known.arxiv === undefined
      ? crossref(known.doi, options).then((found) =>
          found === undefined
            ? undefined
            : { name: "crossref", type: found.work.type, fields: found.work.fields, response: found.response },
        )
      : datacite(known.doi, options)
  const failed = (error: unknown) => ({ error: message(error) })
  const [pdf, cited] = await Promise.all([pdfAt(known.pdf, options, new Set()).catch(failed), citation.catch(failed)])
  if (pdf === undefined || "error" in pdf)
    return {
      notes: [
        `${known.pdf.href} could not be fetched directly (${pdf === undefined ? "it is not a PDF" : pdf.error}), so the page was read`,
      ],
    }
  if (cited === undefined || "error" in cited)
    return {
      notes: [
        `the citation for ${known.doi} could not be had (${cited === undefined ? "not found" : cited.error}), so the page was read for it`,
      ],
    }
  return {
    draft: {
      type: cited.type,
      identifiers: [
        { scheme: "doi", value: known.doi },
        ...(known.arxiv === undefined ? [] : [{ scheme: "arxiv", value: known.arxiv }]),
        { scheme: "url", value: url.href },
      ],
      page: {},
      service: { name: cited.name, fields: cited.fields, response: cited.response },
      copy: { bytes: pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: pdf.url.href },
      notes: [
        `the PDF was fetched directly from ${pdf.url.href}, and the citation from ${cited.name}, without the page`,
      ],
    },
  }
}

interface Cited {
  readonly name: string
  readonly type: string
  readonly fields: Metadata.Fields
  readonly response: Uint8Array
}

/** The citation DataCite registered for a DOI, such as an arXiv preprint's. arXiv's own API forbids crawlers. */
async function datacite(doi: string, options: Options): Promise<Cited | undefined> {
  const fetched = await Fetch.get(`${options.datacite ?? DATACITE}${doi}`, {
    ...options,
    maxBytes: 2 * 1024 * 1024,
  }).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404) return undefined
    throw error
  })
  if (fetched === undefined) return undefined
  const found = Metadata.csl(new TextDecoder().decode(fetched.bytes))
  return found === undefined ? undefined : { name: "datacite", ...found, response: fetched.bytes }
}

interface Followed {
  /** The page the work was found on, as served or as rendered. */
  readonly url: URL
  readonly html: string
  readonly bytes: Uint8Array
  readonly pdf?: Fetch.Fetched
  readonly notes: readonly string[]
}

/**
 * The full text a landing page leads to: the PDF its tags, links or platform name; failing those, the page rendered
 * with JavaScript; failing that, the PDF OpenAlex knows for its DOI. At most `Resolve.MAX_CANDIDATES` URLs are tried
 * at each step, and every one is asked of the caller's rules.
 */
async function follow(
  page: Fetch.Fetched,
  options: Options,
  doi: string | undefined,
  before: readonly string[],
): Promise<Followed> {
  const notes: string[] = [...before]
  let url = page.url
  let bytes = page.bytes
  let html = new TextDecoder().decode(bytes)
  const archived = Resolve.archiveItem(url)
  const tried = new Set<string>()
  const attempt = async (candidates: readonly Resolve.Candidate[]) => {
    for (const candidate of candidates) {
      if (tried.has(candidate.url.href)) continue
      tried.add(candidate.url.href)
      const pdf = await pdfAt(candidate.url, options, tried).catch((error: unknown) => {
        notes.push(`${candidate.url.href} (${candidate.how}) could not be fetched: ${message(error)}`)
        return undefined
      })
      if (pdf !== undefined) {
        notes.push(`the PDF was found through ${candidate.how}: ${pdf.url.href}`)
        return pdf
      }
    }
    return undefined
  }
  const done = (pdf?: Fetch.Fetched): Followed => ({ url, html, bytes, ...(pdf === undefined ? {} : { pdf }), notes })
  if (archived !== undefined) {
    const metadata = await Fetch.get(`https://archive.org/metadata/${encodeURIComponent(archived)}`, options).catch(
      (error: unknown) => {
        notes.push(`archive.org's metadata for ${archived} could not be fetched: ${message(error)}`)
        return undefined
      },
    )
    const candidate =
      metadata === undefined ? undefined : Resolve.archivePdf(archived, new TextDecoder().decode(metadata.bytes))
    const pdf = candidate === undefined ? undefined : await attempt([candidate])
    if (pdf !== undefined) return done(pdf)
  }
  const fromPage = await attempt(Resolve.candidates(html, url))
  if (fromPage !== undefined) return done(fromPage)
  // An archive.org item's files are known from its API; its page is a script shell with nothing more to give.
  if (archived === undefined && options.render !== false && Render.needsScripts(html)) {
    const rendered = await (options.render ?? Render.chromium)(url, options.allow).catch((error: unknown) => {
      notes.push(`the page seems to need JavaScript, but could not be rendered: ${message(error)}`)
      return undefined
    })
    if (rendered !== undefined) {
      url = rendered.url
      html = rendered.html
      bytes = new TextEncoder().encode(rendered.html)
      notes.push("the page was rendered with JavaScript, and the rendered page is what is stored")
      const fromRendered = await attempt(Resolve.candidates(html, url))
      if (fromRendered !== undefined) return done(fromRendered)
    }
  }
  const pageDoi = doi ?? Metadata.page(html, url.href).doi
  if (pageDoi !== undefined) {
    const fromOpenAlex = await openAccess(pageDoi, options, notes)
    const pdf = await attempt(fromOpenAlex)
    if (pdf !== undefined) return done(pdf)
  }
  notes.push("no PDF of the full text was found, so the page itself is stored")
  return done()
}

/** The PDF at `url`, or behind the one viewer page it serves (an OJS galley, a repository's item page). */
async function pdfAt(url: URL, options: Options, tried: Set<string>): Promise<Fetch.Fetched | undefined> {
  // A PDF, or a viewer page that may lead to one; anything else is cancelled after its first bytes.
  const fetched = await Fetch.get(url, {
    ...options,
    accept: (type, head) => Resolve.isPdf(head) || type === "text/html" || type === "application/xhtml+xml",
  })
  if (Resolve.isPdf(fetched.bytes)) return fetched
  if (mediaTypeOfResponse(fetched) !== Extract.HTML_MIME) return undefined
  for (const candidate of Resolve.candidates(new TextDecoder().decode(fetched.bytes), fetched.url)) {
    if (tried.has(candidate.url.href)) continue
    tried.add(candidate.url.href)
    const inner = await Fetch.get(candidate.url, { ...options, accept: (_, head) => Resolve.isPdf(head) }).catch(
      () => undefined,
    )
    if (inner !== undefined && Resolve.isPdf(inner.bytes)) return inner
  }
  return undefined
}

/** The open-access copies OpenAlex lists for a DOI. Not finding the work, or not reaching OpenAlex, is a note. */
async function openAccess(doi: string, options: Options, notes: string[]) {
  const url = `${options.openalex ?? Resolve.OPENALEX}doi:${encodeURIComponent(doi)}`
  // OpenAlex answers a DOI it does not hold with 404, which is an answer: it lists no copy.
  const fetched = await Fetch.get(url, options).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404) return null
    notes.push(`OpenAlex could not be asked for an open-access copy of ${doi}: ${message(error)}`)
    return undefined
  })
  if (fetched === null) notes.push(`OpenAlex lists no open-access copy of ${doi}`)
  if (fetched === undefined || fetched === null) return []
  const found = Resolve.openAlexLocations(new TextDecoder().decode(fetched.bytes))
  if (found.length === 0) notes.push(`OpenAlex lists no open-access copy of ${doi}`)
  return found
}

async function fromDoi(doi: string, options: Options): Promise<Draft> {
  const notes: string[] = []
  // Crossref gives the citation and OpenAlex the open-access copies; they are different hosts, so both are asked at once.
  const [service, located] = await Promise.all([crossref(doi, options), openAccess(doi, options, notes)])
  if (service === undefined) throw new Error(`Crossref does not know the DOI ${doi}`)
  // An open-access copy is the full text; the citation still comes from Crossref.
  for (const candidate of located) {
    const pdf = await pdfAt(candidate.url, options, new Set()).catch((error: unknown) => {
      notes.push(`${candidate.url.href} (${candidate.how}) could not be fetched: ${message(error)}`)
      return undefined
    })
    if (pdf === undefined) continue
    return {
      type: service.work.type,
      identifiers: identifiers({ doi }),
      page: {},
      service: { fields: service.work.fields, response: service.response },
      copy: { bytes: pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: pdf.url.href },
      notes: [...notes, `the PDF was found through ${candidate.how}: ${pdf.url.href}`],
    }
  }
  const abstract = service.work.abstract
  return {
    type: service.work.type,
    identifiers: identifiers({ doi }),
    page: {},
    service: { fields: service.work.fields, response: service.response },
    ...(abstract === undefined
      ? {}
      : {
          copy: {
            bytes: new TextEncoder().encode(abstract),
            mediaType: Extract.TEXT_MIME,
            content: "abstract" as const,
            from: `https://doi.org/${encodeURI(doi)}`,
          },
        }),
    notes: [
      abstract === undefined
        ? "Crossref supplied no abstract and no full text; add a file or a URL to quote from it"
        : "only the abstract is stored, so every quote from it is flagged abstract-only",
      ...notes,
    ],
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

interface Extraction {
  readonly blocks: readonly Extract.Block[]
  readonly extractor: { readonly id: string; readonly version: string }
  readonly notes: readonly string[]
}

/** The copy's text as blocks. A PDF that pdf.js cannot open is still stored; it just has no text. */
async function extract(draft: Draft): Promise<Extraction | undefined> {
  if (draft.copy === undefined) return undefined
  const { bytes, mediaType } = draft.copy
  if (mediaType !== Extract.PDF_MIME) {
    const blocks = Extract.blocksOf(mediaType, bytes)
    return blocks === undefined
      ? undefined
      : { blocks, extractor: { id: extractorOf(mediaType), version: "1" }, notes: [] }
  }
  const extractor = { id: Pdf.ID, version: Pdf.VERSION }
  const read = await Pdf.blocks(bytes).then(
    (value) => value,
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  )
  if ("error" in read) return { blocks: [], extractor, notes: [`the PDF could not be read: ${read.error}`] }
  return {
    blocks: read.blocks,
    extractor,
    notes: read.dropped > 0 ? [`${read.dropped} running header, footer and page-number lines were left out`] : [],
  }
}

/** The revisions an add writes. Every field names where it came from: the service's stored answer, or the copy. */
function build(store: Store.Store, input: Input, options: Options, draft: Draft, extraction: Extraction | undefined) {
  const response = draft.service === undefined ? undefined : store.admit(draft.service.response).digest
  const landing = draft.landing === undefined ? undefined : store.admit(draft.landing.response).digest
  const copyBlob = draft.copy === undefined ? undefined : store.admit(draft.copy.bytes).digest
  const fields = {
    ...(copyBlob === undefined ? {} : originate(draft.page, { by: "file", copy: copyBlob })),
    ...(landing === undefined || draft.landing === undefined
      ? {}
      : originate(draft.landing.fields, { by: "service", service: "landing-page", response: landing })),
    ...(response === undefined || draft.service === undefined
      ? {}
      : originate(draft.service.fields, { by: "service", service: draft.service.name ?? "crossref", response })),
  }
  const source = Receipt.program(store, options, "source", { type: draft.type, identifiers: draft.identifiers, fields })
  const metadata = input.title === undefined ? [] : [title(store, options, source, input.title)]
  if (draft.copy === undefined || copyBlob === undefined)
    return { status: "metadata-only" as const, source, all: [source, ...metadata], notes: [] }
  const copy = Receipt.program(store, options, "copy", {
    source: ResearchRecord.refOf(source),
    blob: copyBlob,
    mediaType: draft.copy.mediaType,
    size: draft.copy.bytes.length,
    content: draft.copy.content,
    retrieved: { from: draft.copy.from, at: Receipt.now(options) },
    licence: "none",
  })
  const extracted = represent(store, options, copy, extraction)
  if (extracted.representation === undefined)
    return { status: "no-text" as const, source, copy, all: [source, copy, ...metadata], notes: extracted.notes }
  return {
    status: draft.copy.content === "abstract" ? ("abstract-only" as const) : ("added" as const),
    source,
    copy,
    representation: extracted.representation,
    all: [source, copy, extracted.representation, ...metadata],
    notes: extracted.notes,
  }
}

/** The representation of a copy's text, or the reason there is none. */
function represent(
  store: Store.Store,
  options: Options,
  copy: ResearchRecord.Revision<"copy">,
  extraction: Extraction | undefined,
) {
  const extracted = extraction === undefined ? undefined : Tree.build(extraction.blocks)
  const notes = extraction?.notes ?? []
  if (extraction === undefined || extracted === undefined || extracted.text.trim() === "") {
    const note =
      copy.body.mediaType === Extract.PDF_MIME
        ? "the PDF has no text layer (a scan, perhaps); the file is stored, but OCR is not built yet, so it cannot be quoted"
        : "the extractor found no text in this file"
    return { representation: undefined, notes: [...notes, note] }
  }
  const representation = Receipt.program(store, options, "representation", {
    copy: ResearchRecord.refOf(copy),
    blob: store.admit(new TextEncoder().encode(extracted.text)).digest,
    extractor: extraction.extractor,
    tree: { digest: store.admit(Tree.encode(extracted.tree)).digest, schema: Tree.SCHEMA },
    ocr: false,
  })
  return { representation, notes }
}

function hasText(graph: Graph.Graph, copy: ResearchRecord.Revision<"copy">) {
  return graph
    .heads(graph.lastSeq)
    .some((entry) => entry.revision.kind === "representation" && entry.revision.body.copy.objectId === copy.objectId)
}

/**
 * A proposed title is the initiator's metadata: an agent's is a judgment, flagged on every claim that cites the
 * source; a researcher's is a decision, with how it was confirmed.
 */
function title(store: Store.Store, options: Options, source: ResearchRecord.Revision<"source">, value: string) {
  const initiator = options.context.initiator
  const body = { type: "metadata", source: ResearchRecord.refOf(source), field: "title", value }
  if (initiator.voice === "program") throw new Error("a title is proposed by an agent or the researcher")
  const decision = initiator.voice === "researcher"
  const content = decision
    ? {
        ...body,
        reason: "the researcher gave the title when adding the work",
        attestation: options.attestation ?? { level: "unattested", surface: TOOL },
      }
    : { ...body, reason: "the agent gave the title when adding the work" }
  const objectId = decision
    ? ResearchRecord.decisionObjectId(content as ResearchRecord.Body<"decision">)
    : Receipt.objectId("judgment")
  // A decision's object id is derived from its subject, so a second title for the same source revises the first.
  const previous = decision ? store.latest(objectId) : undefined
  return ResearchRecord.create({
    projectId: store.projectId,
    kind: decision ? "decision" : "judgment",
    schema: decision ? "decision@1" : "judgment@1",
    objectId,
    parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
    author: initiator,
    context: options.context,
    body: content,
  })
}

function tool(input: Input, output: unknown): Receipt.Tool {
  return {
    tool: TOOL,
    version: VERSION,
    replay: "stored",
    input,
    output,
    schema: { input: "library-add-input@1", output: "library-add-output@1" },
  }
}

async function crossref(doi: string, options: Options) {
  // Crossref answers an unknown DOI with 404; any other failure, a rate limit included, is the caller's to see.
  const fetched = await Fetch.get(`${options.crossref ?? CROSSREF}${encodeURIComponent(doi)}`, options).catch(
    (error: unknown) => {
      if (error instanceof Fetch.FetchError && error.status === 404) return undefined
      throw error
    },
  )
  if (fetched === undefined) return undefined
  const work = Metadata.crossref(new TextDecoder().decode(fetched.bytes))
  return work === undefined ? undefined : { work, response: fetched.bytes }
}

function originate(fields: Metadata.Fields, origin: unknown) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value, origin }]))
}

function identifiers(found: { readonly doi?: string; readonly url?: string }) {
  return [
    ...(found.doi === undefined ? [] : [{ scheme: "doi", value: found.doi }]),
    ...(found.url === undefined ? [] : [{ scheme: "url", value: found.url }]),
  ]
}

function stringField(value: Metadata.Fields[string] | undefined) {
  return typeof value === "string" ? value : undefined
}

/** A response's media type from its header, or from its bytes when it is a PDF the server did not call one. */
function mediaTypeOfResponse(fetched: Fetch.Fetched) {
  return Resolve.isPdf(fetched.bytes) ? Extract.PDF_MIME : mediaTypeOfHeader(fetched.mediaType)
}

function mediaTypeOfHeader(header: string) {
  if (header === "application/pdf") return Extract.PDF_MIME
  if (header === "text/html" || header === "application/xhtml+xml") return Extract.HTML_MIME
  if (header === "text/markdown") return Extract.MARKDOWN_MIME
  return Extract.TEXT_MIME
}

function extractorOf(mediaType: string) {
  if (mediaType === Extract.HTML_MIME) return "research-html"
  if (mediaType === Extract.MARKDOWN_MIME) return "research-markdown"
  return "research-text"
}
