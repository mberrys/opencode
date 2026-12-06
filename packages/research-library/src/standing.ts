export * as Standing from "./standing.js"

import { Canonical, type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Fetch } from "./fetch.js"
import { Match } from "./match.js"
import { Receipt } from "./receipt.js"
import { Resolve } from "./resolve.js"

/**
 * A source's standing (board issue #59, its retraction slice): whether the work was retracted, drew an expression of
 * concern, or was corrected, as Crossref's update metadata (`updated-by`, Retraction Watch's data among it) and
 * OpenAlex's `is_retracted` record it. No model reads anything here.
 *
 * What is stored is each service's answer itself, as a program artifact over the source (`CROSSREF`, `OPENALEX`), so
 * every notice can be checked again from the record alone. The standing is derived from those answers when it is read,
 * at a sequence fence: for each service, its newest answer for the source's confirmed DOI. A lookup that failed writes
 * nothing, so it never hides a notice an earlier answer recorded, and a source never looked up is `unchecked`, which is
 * never a failing grade.
 */

export const CROSSREF = "library.standing.crossref@1"
export const OPENALEX = "library.standing.openalex@1"
export const CROSSREF_SCHEMA = "crossref-works-response@1"
export const OPENALEX_SCHEMA = "openalex-work-response@1"
export const TOOL = "library.standing"
export const VERSION = "1"

/** What a notice says of the work, Crossref's update types folded. */
export type Kind =
  | "retraction"
  | "partial-retraction"
  | "expression-of-concern"
  | "correction"
  | "update"
  | "reinstatement"
  | "other"

/**
 * `retracted`: Crossref records a retraction (or withdrawal, removal) and no later reinstatement. `needs-review`: a
 * notice the rules cannot settle (a partial retraction, a reinstatement, a type they do not know). `retracted-unconfirmed`:
 * only OpenAlex flags the work as retracted, with no notice behind it. `concern`: an expression of concern.
 * `corrected`: a correction, erratum, addendum or new version. `no-notice`: the services that answered record none,
 * which is not a clean bill: OpenAlex alone knows nothing of concerns or corrections. `unchecked`: no service answered
 * for the source's DOI, or it has none.
 */
export type Status =
  | "retracted"
  | "needs-review"
  | "retracted-unconfirmed"
  | "concern"
  | "corrected"
  | "no-notice"
  | "unchecked"

/** The statuses a claim citing the source is held for: the researcher fixes or accepts each. */
export const BLOCKING: readonly Status[] = ["retracted", "needs-review", "retracted-unconfirmed", "concern"]
/** The statuses an answer discloses without holding it. */
export const DISCLOSED: readonly Status[] = ["corrected"]

export interface Notice {
  readonly kind: Kind
  /** Crossref's own type, such as `expression_of_concern`. */
  readonly type: string
  /** The notice's own DOI. */
  readonly notice?: string
  /** When the notice was issued, as Crossref dates it (YYYY, YYYY-MM or YYYY-MM-DD). */
  readonly date?: string
  readonly label?: string
  /** Who told Crossref: `publisher` or `retraction-watch`. */
  readonly by: string
  /** The Retraction Watch database id, when Retraction Watch is the source. */
  readonly recordId?: string
  /** The stored Crossref answer the notice was read from. */
  readonly origin: Ref.Exact
}

export interface Read {
  readonly source: string
  /** The source's confirmed DOI at the fence, if it has one. */
  readonly doi?: string
  readonly status: Status
  readonly notices: readonly Notice[]
  /** OpenAlex's `is_retracted`, with the answer it was read from. */
  readonly openalex?: { readonly retracted: boolean; readonly origin: Ref.Exact }
  /** The DOIs this work is itself a notice about (Crossref `update-to`): the library holds the notice, not the paper. */
  readonly noticeOf: readonly { readonly kind: Kind; readonly doi: string }[]
  /** The answers read, sorted: what a verdict that read this standing names among its inputs. */
  readonly read: readonly Ref.Exact[]
  /**
   * A short digest of what the notices say, the same however many services report one notice: a researcher's
   * acceptance names it, so a new notice reopens the acceptance and a duplicate does not.
   */
  readonly key: string
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the services' answers

interface Parsed {
  readonly doi: string
  readonly notices: readonly Omit<Notice, "origin">[]
  readonly noticeOf: readonly { readonly kind: Kind; readonly doi: string }[]
}

/**
 * The notices a Crossref works answer records about its work (`updated-by`) and the works it is itself a notice about
 * (`update-to`). Undefined when it is not a works answer or names no DOI. Crossref's documentation shows the Retraction
 * Watch `record-id` both as a number and as a string, so both are read.
 */
export function crossref(answer: string): Parsed | undefined {
  const parsed = json(answer) as { message?: Record<string, unknown> } | undefined
  const message = parsed?.message
  if (message === undefined || typeof message !== "object" || message === null) return undefined
  if (typeof message.DOI !== "string" || message.DOI.trim() === "") return undefined
  const updates = (value: unknown) => (Array.isArray(value) ? value : []).filter(isObject).flatMap(update)
  return {
    doi: message.DOI,
    notices: updates(message["updated-by"]),
    noticeOf: updates(message["update-to"]).flatMap((item) =>
      item.notice === undefined ? [] : [{ kind: item.kind, doi: item.notice }],
    ),
  }
}

function update(item: Record<string, unknown>): Omit<Notice, "origin">[] {
  const type = typeof item.type === "string" ? item.type : undefined
  if (type === undefined || type.trim() === "") return []
  const record = item["record-id"]
  const date = dateOf(item.updated)
  return [
    {
      kind: kindOf(type),
      type,
      ...(typeof item.DOI === "string" && item.DOI !== "" ? { notice: item.DOI } : {}),
      ...(date === undefined ? {} : { date }),
      ...(typeof item.label === "string" && item.label !== "" ? { label: item.label } : {}),
      by: typeof item.source === "string" && item.source !== "" ? item.source : "publisher",
      ...(typeof record === "string" || typeof record === "number" ? { recordId: String(record) } : {}),
    },
  ]
}

/** Crossref's update types, folded. A type the rules do not know is `other`, which needs the researcher's review. */
export function kindOf(type: string): Kind {
  const name = type
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
  if (["retraction", "withdrawal", "removal", "retracted"].includes(name)) return "retraction"
  if (name === "partial_retraction") return "partial-retraction"
  if (name === "expression_of_concern" || name === "concern") return "expression-of-concern"
  if (["correction", "erratum", "corrigendum", "addendum"].includes(name)) return "correction"
  if (["clarification", "new_version", "new_edition"].includes(name)) return "update"
  if (name === "reinstatement") return "reinstatement"
  return "other"
}

/** OpenAlex's `is_retracted` for its work, and the DOI it gives. Undefined when it is not a work or names no DOI. */
export function openalex(answer: string): { readonly doi: string; readonly retracted?: boolean } | undefined {
  const parsed = json(answer)
  if (!isObject(parsed) || typeof parsed.doi !== "string" || parsed.doi === "") return undefined
  return {
    doi: parsed.doi,
    ...(typeof parsed.is_retracted === "boolean" ? { retracted: parsed.is_retracted } : {}),
  }
}

/** The status the notices and OpenAlex's flag come to. */
export function statusOf(
  notices: readonly Pick<Notice, "kind" | "date">[],
  openalexRetracted: boolean | undefined,
  answered: boolean,
): Status {
  if (!answered) return "unchecked"
  const kinds = new Set(notices.map((item) => item.kind))
  if (kinds.has("retraction") && !kinds.has("reinstatement")) return "retracted"
  if (kinds.has("reinstatement") || kinds.has("partial-retraction") || kinds.has("other")) return "needs-review"
  if (openalexRetracted === true) return "retracted-unconfirmed"
  if (kinds.has("expression-of-concern")) return "concern"
  if (kinds.has("correction") || kinds.has("update")) return "corrected"
  return "no-notice"
}

// ---------------------------------------------------------------------------------------------------------------
// Asking the services

export type Answer = { readonly bytes: Uint8Array } | { readonly found: false } | { readonly error: string }

export interface Asked {
  readonly doi: string
  readonly crossref: Answer
  readonly openalex: Answer
}

export interface LookupOptions extends Fetch.Options {
  /** Crossref's works endpoint, such as a mirror's. */
  readonly crossref?: string
  /** OpenAlex's works endpoint. */
  readonly openalex?: string
}

export const CROSSREF_API = "https://api.crossref.org/works/"

/**
 * Asks Crossref and OpenAlex about a DOI, at once (they are different hosts). An answer the caller already had for the
 * same DOI, such as the Crossref answer `library.add` cited, is used as it is, not asked for again.
 */
export async function lookup(
  doi: string,
  options: LookupOptions,
  had: { readonly crossref?: Uint8Array; readonly openalex?: Uint8Array } = {},
): Promise<Asked> {
  const ask = async (url: string, have: Uint8Array | undefined): Promise<Answer> => {
    if (have !== undefined) return { bytes: have }
    return Fetch.get(url, options).then(
      (fetched): Answer => ({ bytes: fetched.bytes }),
      (error: unknown): Answer =>
        error instanceof Fetch.FetchError && error.status === 404
          ? { found: false }
          : { error: error instanceof Error ? error.message : String(error) },
    )
  }
  const [fromCrossref, fromOpenAlex] = await Promise.all([
    ask(`${options.crossref ?? CROSSREF_API}${encodeURIComponent(doi)}`, had.crossref),
    ask(`${options.openalex ?? Resolve.OPENALEX}doi:${encodeURIComponent(doi)}`, had.openalex),
  ])
  return { doi, crossref: fromCrossref, openalex: fromOpenAlex }
}

/**
 * The revisions that record what the services answered for `source`: one artifact per answer whose DOI is the one
 * asked about, holding the answer's bytes. A service that could not be asked, did not know the DOI, or answered for
 * another work writes nothing; the notes say so.
 */
export function revisions(
  store: Store.Store,
  actor: Receipt.Actor,
  source: ResearchRecord.Revision<"source">,
  asked: Asked,
) {
  const notes: string[] = []
  const written: ResearchRecord.Revision<"artifact">[] = []
  const wanted = Match.normalDoi(asked.doi)
  const each = (service: "crossref" | "openalex", answer: Answer) => {
    const name = service === "crossref" ? "Crossref" : "OpenAlex"
    if ("error" in answer)
      return notes.push(`${name} could not be asked about ${asked.doi}'s standing: ${answer.error}`)
    // Not knowing the DOI is an answer that says nothing: the standing stays `unchecked` for that service, quietly.
    if ("found" in answer) return
    const text = new TextDecoder().decode(answer.bytes)
    const doi = service === "crossref" ? crossref(text)?.doi : openalex(text)?.doi
    if (doi === undefined) return notes.push(`${name}'s answer about ${asked.doi} could not be read`)
    // OpenAlex merges versions and Crossref has aliases: an answer for another DOI is another work's standing.
    if (Match.normalDoi(doi) !== wanted)
      return notes.push(`${name} answered for ${doi}, not ${asked.doi}, so its answer was not used`)
    written.push(
      Receipt.program(store, actor, "artifact", {
        inputs: [ResearchRecord.refOf(source)],
        output: {
          digest: store.admit(answer.bytes).digest,
          schema: service === "crossref" ? CROSSREF_SCHEMA : OPENALEX_SCHEMA,
          mediaType: "application/json",
        },
        transformation: service === "crossref" ? CROSSREF : OPENALEX,
      }) as ResearchRecord.Revision<"artifact">,
    )
  }
  each("crossref", asked.crossref)
  each("openalex", asked.openalex)
  const answered = (transformation: string) => {
    const artifact = written.find((item) => item.body.transformation === transformation)
    const answer = transformation === CROSSREF ? asked.crossref : asked.openalex
    return artifact === undefined || !("bytes" in answer)
      ? undefined
      : { artifact, text: new TextDecoder().decode(answer.bytes) }
  }
  const fromCrossref = answered(CROSSREF)
  const fromOpenAlex = answered(OPENALEX)
  const standing = derive(
    source.objectId,
    [asked.doi],
    fromCrossref === undefined ? undefined : { artifact: fromCrossref.artifact, parsed: crossref(fromCrossref.text)! },
    fromOpenAlex === undefined ? undefined : { artifact: fromOpenAlex.artifact, parsed: openalex(fromOpenAlex.text)! },
  )
  return { revisions: written, notes, standing }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the standing back from the record

/** The source's DOIs that `library.add` confirmed, at the fence. */
export function doisOf(graph: Graph.Graph, sourceObjectId: string, asOfSeq = graph.lastSeq) {
  const head = graph.latest(sourceObjectId, asOfSeq)?.revision
  if (head === undefined || head.kind !== "source") return []
  return head.body.identifiers.filter((each) => each.scheme === "doi").map((each) => each.value)
}

/**
 * A source's standing at `asOfSeq`: for each service, its newest stored answer for one of the source's confirmed DOIs.
 * An answer for a DOI the source no longer holds is not read.
 */
export function read(store: Store.Reader, graph: Graph.Graph, sourceObjectId: string, asOfSeq = graph.lastSeq): Read {
  const dois = doisOf(graph, sourceObjectId, asOfSeq)
  const wanted = new Set(dois.map(Match.normalDoi))
  const latest = { crossref: undefined, openalex: undefined } as {
    crossref?: { artifact: ResearchRecord.Revision<"artifact">; parsed: Parsed }
    openalex?: { artifact: ResearchRecord.Revision<"artifact">; parsed: { doi: string; retracted?: boolean } }
  }
  if (wanted.size > 0)
    for (const entry of graph.referrers(sourceObjectId)) {
      if (entry.seq > asOfSeq || entry.revision.kind !== "artifact") continue
      const artifact = entry.revision as ResearchRecord.Revision<"artifact">
      const transformation = artifact.body.transformation
      if (transformation !== CROSSREF && transformation !== OPENALEX) continue
      const text = blob(store, artifact.body.output.digest)
      if (text === undefined) continue
      if (transformation === CROSSREF) {
        const parsed = crossref(text)
        if (parsed !== undefined && wanted.has(Match.normalDoi(parsed.doi))) latest.crossref = { artifact, parsed }
      } else {
        const parsed = openalex(text)
        if (parsed !== undefined && wanted.has(Match.normalDoi(parsed.doi))) latest.openalex = { artifact, parsed }
      }
    }
  return derive(sourceObjectId, dois, latest.crossref, latest.openalex)
}

function derive(
  sourceObjectId: string,
  dois: readonly string[],
  fromCrossref: { readonly artifact: ResearchRecord.Revision<"artifact">; readonly parsed: Parsed } | undefined,
  fromOpenAlex:
    | { readonly artifact: ResearchRecord.Revision<"artifact">; readonly parsed: { readonly retracted?: boolean } }
    | undefined,
): Read {
  const crossrefRef = fromCrossref === undefined ? undefined : ResearchRecord.refOf(fromCrossref.artifact)
  const notices = (fromCrossref?.parsed.notices ?? []).map((item) => ({ ...item, origin: crossrefRef! }))
  const openalexRef = fromOpenAlex === undefined ? undefined : ResearchRecord.refOf(fromOpenAlex.artifact)
  const retracted = fromOpenAlex?.parsed.retracted
  const read = [crossrefRef, openalexRef].filter((ref) => ref !== undefined).toSorted(Ref.compare)
  const status = statusOf(notices, retracted, read.length > 0)
  return {
    source: sourceObjectId,
    ...(dois[0] === undefined ? {} : { doi: dois[0] }),
    status,
    notices,
    ...(retracted === undefined || openalexRef === undefined ? {} : { openalex: { retracted, origin: openalexRef } }),
    noticeOf: fromCrossref?.parsed.noticeOf ?? [],
    read,
    key: keyOf(notices, retracted),
  }
}

/** The notices as one short digest: each notice once (kind and notice DOI, else its date), and OpenAlex's flag. */
function keyOf(notices: readonly Pick<Notice, "kind" | "notice" | "date">[], retracted: boolean | undefined) {
  const items = [
    ...new Set([
      ...notices.map(
        (item) => `${item.kind}:${item.notice === undefined ? (item.date ?? "") : Match.normalDoi(item.notice)}`,
      ),
      ...(retracted === true ? ["openalex-retracted"] : []),
    ]),
  ].toSorted()
  return Canonical.digest(items).slice("sha256:".length, "sha256:".length + 12)
}

/** What the standing says, in a line: the status and the notices behind it, with who recorded each. */
export function describe(standing: Pick<Read, "status" | "notices" | "openalex">) {
  const notices = [
    ...new Map(standing.notices.map((item) => [`${item.kind}:${item.notice ?? item.date}`, item])).values(),
  ]
  const told = (kind: Kind) =>
    notices
      .filter((item) => item.kind === kind)
      .map((item) => {
        const by = [
          ...new Set(
            standing.notices
              .filter((other) => other.kind === kind && (other.notice ?? other.date) === (item.notice ?? item.date))
              .map((other) => (other.by === "retraction-watch" ? "Retraction Watch" : other.by)),
          ),
        ].join(", ")
        return [item.notice === undefined ? undefined : `notice ${item.notice}`, item.date, `Crossref, from ${by}`]
          .filter((part) => part !== undefined)
          .join(", ")
      })
  const with_ = (kind: Kind) => {
    const list = told(kind)
    return list.length === 0 ? "" : ` (${list.join("; ")})`
  }
  switch (standing.status) {
    case "retracted":
      return `retracted${with_("retraction")}`
    case "needs-review": {
      const odd = notices.filter((item) => ["partial-retraction", "reinstatement", "other"].includes(item.kind))
      return `a notice the rules cannot settle needs review: ${odd.map((item) => `${item.type}${item.notice === undefined ? "" : ` ${item.notice}`}`).join("; ")}`
    }
    case "retracted-unconfirmed":
      return "flagged as retracted by OpenAlex only, with no retraction notice in Crossref"
    case "concern":
      return `under an expression of concern${with_("expression-of-concern")}`
    case "corrected":
      return `corrected${with_("correction")}${with_("update")}`
    case "no-notice":
      return "no notice found"
    case "unchecked":
      return "not checked for retractions"
  }
}

// ---------------------------------------------------------------------------------------------------------------
// On demand

/**
 * Looks up the standing of `sources` (every source with a confirmed DOI, when none are named) and commits the answers
 * with the receipt of one `library.standing` call. A source with no confirmed DOI is reported, not looked up.
 */
export async function refresh(
  store: Store.Store,
  sources: readonly string[] | undefined,
  options: LookupOptions & Receipt.Actor,
) {
  const started = Receipt.now(options)
  const graph = store.graph()
  const ids = sources ?? [
    ...new Set(
      graph
        .ofKind("source")
        .filter((entry) => graph.isHead(entry))
        .map((entry) => entry.revision.objectId),
    ),
  ]
  const results: { source: string; doi?: string; asked: boolean; notes: readonly string[] }[] = []
  const written: ResearchRecord.Revision<"artifact">[] = []
  for (const id of ids) {
    const head = graph.latest(id)?.revision
    if (head === undefined || head.kind !== "source") throw new Error(`no source has the id ${id}`)
    const doi = doisOf(graph, id)[0]
    if (doi === undefined) {
      results.push({
        source: id,
        asked: false,
        notes: ["the source has no confirmed DOI, so its standing cannot be looked up"],
      })
      continue
    }
    const asked = await lookup(doi, options)
    const made = revisions(store, options, head as ResearchRecord.Revision<"source">, asked)
    written.push(...made.revisions)
    results.push({ source: id, doi, asked: true, notes: made.notes })
  }
  const output = {
    sources: results.map(({ source, doi, asked }) => ({ source, ...(doi === undefined ? {} : { doi }), asked })),
  }
  const committed = Receipt.commit(
    store,
    options,
    started,
    {
      tool: TOOL,
      version: VERSION,
      replay: "stored",
      input: { sources: sources ?? "all" },
      output: { ...output, written: written.map(ResearchRecord.refOf) },
      schema: { input: "library-standing-input@1", output: "library-standing-output@1" },
    },
    written,
  )
  const after = store.graph()
  return {
    receipt: committed.receipt,
    sources: results.map((item) => {
      const standing = read(store, after, item.source)
      return { ...item, status: standing.status, detail: describe(standing) }
    }),
  }
}

function blob(store: Store.Reader, digest: string) {
  try {
    return new TextDecoder().decode(store.readBlob(digest as Canonical.Digest))
  } catch {
    return undefined
  }
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function dateOf(value: unknown) {
  if (!isObject(value)) return undefined
  const parts = (value["date-parts"] as unknown[] | undefined)?.[0]
  if (!Array.isArray(parts) || parts.length === 0 || !parts.every((part) => typeof part === "number")) return undefined
  return parts.map((part, index) => (index === 0 ? String(part) : String(part).padStart(2, "0"))).join("-")
}
