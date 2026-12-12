export * as Search from "./search.js"

import { Option, Schema } from "effect"
import { Fetch } from "./fetch.js"

/**
 * Scholarly search with a second source (thread "Add a second paper search source", 2026-12-10).
 *
 * OpenAlex charges for search: $0.001 a query, out of $1 a day with a free key ($0.10 without one), reset at 00:00 UTC.
 * Its single-work lookups (DOI, open-access copies, standing, cards) cost nothing, so only search needs a second
 * source. Crossref is the second: free, no key, and already the library's citation service. Semantic Scholar is the
 * third: free, better ranking for a topic query, but about one request a second (with `S2_API_KEY`) or
 * a shared unkeyed pool without one. Michael chose this order (2026-12-10).
 *
 * The two indexes rank differently and hold different works, so a search's results depend on which one answered. That
 * makes the source a variable of any comparison between runs: every result names the source that served it and the
 * sources that failed before it, and a run can pin one source (`OPENCODE_RESEARCH_SEARCH`), so that no experiment
 * cell mixes them unawares. Pinned, a source that cannot answer is an error, never a quiet switch.
 */

export type Source = "openalex" | "crossref" | "semanticscholar"

/** `auto`: OpenAlex, then Crossref, then Semantic Scholar, the first that answers. A source name: that source alone. */
export type Mode = "auto" | Source

export const SOURCES: readonly Source[] = ["openalex", "crossref", "semanticscholar"]

/**
 * Set in the environment of the server and of `opencode research run`, like `OPENCODE_RESEARCH_PROMPTS`: a runner
 * sets it per process, and no forgotten config file can change it.
 */
export const VARIABLE = "OPENCODE_RESEARCH_SEARCH"

export const OPENALEX = "https://api.openalex.org/works"
export const CROSSREF = "https://api.crossref.org/works"
export const SEMANTIC_SCHOLAR = "https://api.semanticscholar.org/graph/v1/paper/search"

/** The search mode `env` asks for: a source's name, or `auto` for anything else (unset included). */
export function mode(env: Record<string, string | undefined> = process.env): Mode {
  const value = env[VARIABLE]?.trim().toLowerCase()
  return (SOURCES as readonly string[]).includes(value ?? "") ? (value as Source) : "auto"
}

export interface Work {
  readonly title: string
  readonly doi?: string
  readonly year?: number
}

/** A source that was asked and could not answer, and why. */
export interface Miss {
  readonly source: Source
  readonly reason: string
}

export interface Result {
  readonly works: readonly Work[]
  /** The source whose answer `works` is. */
  readonly source: Source
  /** The sources asked before it that could not answer, in order. Empty when the first source answered. */
  readonly missed: readonly Miss[]
  /** When the answer was fetched, if it came from this process's cache rather than a new request. */
  readonly cachedAt?: string
}

export interface Options {
  readonly allow: Fetch.Options["allow"]
  readonly mode?: Mode
  readonly fetch?: typeof fetch
  /** The endpoints, for tests. */
  readonly openalex?: string
  readonly crossref?: string
  readonly semanticScholar?: string
  /** An address for Crossref's polite pool; `CROSSREF_MAILTO` when absent. None is sent without one. */
  readonly mailto?: string
  /** The clock, for tests. */
  readonly now?: () => number
  /** The least time between two Semantic Scholar requests, process-wide; `S2_GAP_MS` by default. For tests. */
  readonly s2GapMs?: number
  /** The least time between two Crossref queries, process-wide; by default as its pool allows. For tests. */
  readonly crossrefGapMs?: number
}

export class SearchError extends Error {
  constructor(
    message: string,
    readonly missed: readonly Miss[],
  ) {
    super(message)
    this.name = "SearchError"
  }
}

/**
 * When OpenAlex last refused for spent credit, the time its allowance resets (next 00:00 UTC). Until then `auto` goes
 * straight to Crossref instead of asking OpenAlex again on every search. Process-wide: the allowance is the key's.
 */
let spentUntil: number | undefined

/**
 * Answers already fetched, by source, query and size: a run's agents often repeat a search, and OpenAlex charges for
 * each one. Process-wide, for `CACHE_MS`, at most `CACHE_SIZE` entries (the oldest dropped first). A hit is the same
 * answer, so it is recorded like a fetch, with `cachedAt` saying when it was fetched.
 */
const cache = new Map<string, { readonly works: readonly Work[]; readonly at: number }>()
export const CACHE_MS = 24 * 60 * 60 * 1000
export const CACHE_SIZE = 1000

/** Semantic Scholar allows about one request a second per key: its requests are spaced this far apart. */
export const S2_GAP_MS = 1100
/**
 * Crossref's public pool allows one query a second, one at a time (its polite pool, with `CROSSREF_MAILTO`, three a
 * second): its queries go one at a time, spaced this far apart. Concurrent readers otherwise draw 429s together.
 */
export const CROSSREF_GAP_MS = 1100
export const CROSSREF_POLITE_GAP_MS = 350

/** Forgets that OpenAlex's credit was spent, the cache, and the sources' pacing. For tests. */
export function reset() {
  spentUntil = undefined
  cache.clear()
  lanes.clear()
}

const cacheKey = (source: Source, query: string, size: number) =>
  `${source}\u0000${size}\u0000${query.trim().replace(/\s+/g, " ").toLowerCase()}`

const nextMidnightUtc = (now: number) => {
  const day = new Date(now)
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1)
}

/** Works matching `query`, from the source the mode names, or in `auto` from the first source that answers. */
export async function find(query: string, limit: number, options: Options): Promise<Result> {
  const wanted = options.mode ?? mode()
  const now = options.now ?? Date.now
  const size = Math.min(Math.max(Math.round(limit), 1), 50)
  const order: readonly Source[] = wanted === "auto" ? SOURCES : [wanted]
  const missed: Miss[] = []
  for (const source of order) {
    const key = cacheKey(source, query, size)
    const hit = cache.get(key)
    if (hit !== undefined && now() - hit.at < CACHE_MS)
      return { works: hit.works, source, missed, cachedAt: new Date(hit.at).toISOString() }
    if (hit !== undefined) cache.delete(key)
    if (wanted === "auto" && source === "openalex" && spentUntil !== undefined) {
      if (now() < spentUntil) {
        missed.push({ source, reason: `daily credit spent; resets ${new Date(spentUntil).toISOString()}` })
        continue
      }
      spentUntil = undefined
    }
    try {
      const works = await inLane(source, gapOf(source, options), () => SEARCH[source](query, size, options))
      cache.set(key, { works, at: now() })
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
      return { works, source, missed }
    } catch (error) {
      const spent = error instanceof Fetch.FetchError && error.code === "status" && error.status === 429
      if (spent && source === "openalex") spentUntil = nextMidnightUtc(now())
      missed.push({
        source,
        reason: spent ? `rate limit or daily credit spent (429): ${message(error)}` : message(error),
      })
    }
  }
  const tried = missed.map((miss) => `${miss.source}: ${miss.reason}`).join("; ")
  throw new SearchError(
    wanted === "auto"
      ? `no search source could answer (${tried})`
      : `this run pins its search source to ${wanted} (${VARIABLE}), which could not answer: ${tried}`,
    missed,
  )
}

/** The least time between two requests to a source, or none for OpenAlex, which limits by credit, not by rate. */
function gapOf(source: Source, options: Options) {
  if (source === "semanticscholar") return options.s2GapMs ?? S2_GAP_MS
  if (source === "crossref")
    return options.crossrefGapMs ?? (crossrefMailto(options) === undefined ? CROSSREF_GAP_MS : CROSSREF_POLITE_GAP_MS)
  return 0
}

/** Each paced source's queue: when the next request may start, and the request before it. Process-wide. */
const lanes = new Map<string, { next: number; tail: Promise<unknown> }>()

/**
 * Runs `work` in `lane`, one request at a time, each starting at least `gap` after the one before it ended, so
 * concurrent readers never send two at once, and a request that waited out a 429 inside `work` is not followed at
 * once by the next. A lane with no gap runs `work` at once.
 */
export async function inLane<T>(lane: string, gap: number, work: () => Promise<T>): Promise<T> {
  if (gap <= 0) return work()
  const state = lanes.get(lane) ?? { next: 0, tail: Promise.resolve() }
  lanes.set(lane, state)
  const turn = state.tail.then(async () => {
    const wait = state.next - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      return await work()
    } finally {
      state.next = Date.now() + gap
    }
  })
  state.tail = turn.catch(() => undefined)
  return turn
}

/** The address for Crossref's polite pool, if one is set: `mailto`, or `CROSSREF_MAILTO`. */
export function crossrefMailto(options: { readonly mailto?: string }) {
  const mailto = (options.mailto ?? process.env.CROSSREF_MAILTO)?.trim()
  return mailto === undefined || mailto === "" ? undefined : mailto
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const Text = Schema.optional(Schema.NullOr(Schema.String))

/** The part of an OpenAlex works answer a search lists. OpenAlex sends null for a field it does not know. */
const OpenAlexAnswer = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ title: Text, doi: Text, publication_year: Schema.optional(Schema.NullOr(Schema.Number)) }),
  ),
})

const decodeOpenAlex = Schema.decodeUnknownOption(Schema.fromJsonString(OpenAlexAnswer))

async function openalex(query: string, size: number, options: Options): Promise<Work[]> {
  const url = new URL(options.openalex ?? OPENALEX)
  url.searchParams.set("search", query)
  url.searchParams.set("per-page", String(size))
  const fetched = await Fetch.get(url, { allow: options.allow, fetch: options.fetch, maxBytes: 5 * 1024 * 1024 })
  const answer = decodeOpenAlex(new TextDecoder().decode(fetched.bytes))
  if (Option.isNone(answer)) throw new Error("OpenAlex did not answer with a list of works")
  return answer.value.results.flatMap((work) =>
    work.title === undefined || work.title === null
      ? []
      : [
          {
            title: work.title,
            ...(typeof work.doi === "string" ? { doi: work.doi.replace(/^https:\/\/doi\.org\//, "") } : {}),
            ...(typeof work.publication_year === "number" ? { year: work.publication_year } : {}),
          },
        ],
  )
}

/**
 * Crossref types that are research works or their versions. Crossref also lists journal issues, peer reviews,
 * components, grants and the like, which a search for works should not return. OpenAlex's search does not filter by
 * type, so this is one of the ways the two sources differ, and why their results are not pooled.
 */
export const CROSSREF_TYPES = [
  "journal-article",
  "proceedings-article",
  "book-chapter",
  "book",
  "monograph",
  "edited-book",
  "reference-entry",
  "posted-content",
  "report",
  "dissertation",
] as const

const Parts = Schema.optional(
  Schema.NullOr(
    Schema.Struct({ "date-parts": Schema.optional(Schema.Array(Schema.Array(Schema.NullOr(Schema.Number)))) }),
  ),
)

const CrossrefAnswer = Schema.Struct({
  message: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        title: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
        DOI: Text,
        issued: Parts,
        published: Parts,
      }),
    ),
  }),
})

const decodeCrossref = Schema.decodeUnknownOption(Schema.fromJsonString(CrossrefAnswer))

async function crossref(query: string, size: number, options: Options): Promise<Work[]> {
  const url = new URL(options.crossref ?? CROSSREF)
  url.searchParams.set("query", query)
  url.searchParams.set("rows", String(size))
  url.searchParams.set("select", "DOI,title,issued,published")
  url.searchParams.set("filter", CROSSREF_TYPES.map((type) => `type:${type}`).join(","))
  const mailto = crossrefMailto(options)
  if (mailto !== undefined) url.searchParams.set("mailto", mailto)
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  const answer = decodeCrossref(new TextDecoder().decode(fetched.bytes))
  if (Option.isNone(answer)) throw new Error("Crossref did not answer with a list of works")
  return answer.value.message.items.flatMap((item) => {
    const title = plain(item.title?.[0] ?? "")
    if (title === "") return []
    const year = item.issued?.["date-parts"]?.[0]?.[0] ?? item.published?.["date-parts"]?.[0]?.[0]
    return [
      {
        title,
        ...(typeof item.DOI === "string" && item.DOI !== "" ? { doi: item.DOI.toLowerCase() } : {}),
        ...(typeof year === "number" ? { year } : {}),
      },
    ]
  })
}

/**
 * A Crossref title as text: its JATS or HTML markup removed and its spaces collapsed. Tags are removed until none is
 * left, since removing one can join the pieces of another (`<<i>script>`), and any angle bracket left over goes too:
 * a title is text, never markup, wherever it is shown.
 */
function plain(title: string) {
  let text = title
  for (let previous = ""; previous !== text; ) {
    previous = text
    text = text.replace(/<[^<>]*>/g, "")
  }
  return text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
}

const S2Answer = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          title: Text,
          year: Schema.optional(Schema.NullOr(Schema.Number)),
          externalIds: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
        }),
      ),
    ),
  ),
})

const decodeS2 = Schema.decodeUnknownOption(Schema.fromJsonString(S2Answer))

async function semanticScholar(query: string, size: number, options: Options): Promise<Work[]> {
  const url = new URL(options.semanticScholar ?? SEMANTIC_SCHOLAR)
  url.searchParams.set("query", query)
  url.searchParams.set("limit", String(size))
  url.searchParams.set("fields", "title,year,externalIds")
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  const answer = decodeS2(new TextDecoder().decode(fetched.bytes))
  if (Option.isNone(answer)) throw new Error("Semantic Scholar did not answer with a list of papers")
  return (answer.value.data ?? []).flatMap((paper) => {
    const title = typeof paper.title === "string" ? paper.title.replace(/\s+/g, " ").trim() : ""
    if (title === "") return []
    const doi = paper.externalIds?.["DOI"]
    return [
      {
        title,
        ...(typeof doi === "string" && doi !== "" ? { doi: doi.toLowerCase() } : {}),
        ...(typeof paper.year === "number" ? { year: paper.year } : {}),
      },
    ]
  })
}

const SEARCH: Record<Source, (query: string, size: number, options: Options) => Promise<Work[]>> = {
  openalex,
  crossref,
  semanticscholar: semanticScholar,
}
