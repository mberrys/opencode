export * as Unattended from "./unattended.js"

import { Plugin } from "@opencode/plugin/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Receipt } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import type { Session } from "@opencode/schema/session"
import { unattended } from "@opencode/schema/session-metadata"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import dns from "node:dns/promises"
import { isIP } from "node:net"
import { Evidence } from "./evidence.js"
import { Record as ResearchRecordHandle } from "./record.js"
import { GATE } from "./gate.js"
import { sources } from "./skills.js"
import { PROGRAM, resolveRun, stored } from "./tools.js"

export { GATE }

/**
 * A deep run never waits on a person. `opencode research run` marks its session unattended in the session's metadata
 * (`UNATTENDED`), and the subagents it sends inherit the mark. In such a session:
 *
 * - a permission request that would ask is denied, and the denial is kept in the record as a `research.denied`
 *   receipt, which research_status lists and the answer discloses. The one exception is the library's own gate: the
 *   requests library_find, library_add, library_add_many and library_standing make for a URL the program worked out (an
 *   index's API, a DOI's resolution, the PDF a landing page links to, a redirect), never one a model typed, and never to
 *   a private or local address. Those obey robots.txt and keep a receipt of what they fetched, so they are allowed;
 * - the agents are offered the research team's tools only (`OFFERED`): no shell, no raw web fetch or search, no edits,
 *   and no question to a person. A call to any other tool, from a Code Mode program too, is refused and kept the same
 *   way.
 *
 * Core denies an unattended session's asks on its own (`Permission.Unattended`), so a run stays unattended when this
 * hook is missing. A plugin that turns an ask into an allow before this hook runs is trusted, as everywhere else.
 * Nothing here ever allows a researcher's act: accepting a finding, or adopting or rejecting a claim, are terminal
 * commands that no agent has a tool for.
 */

const DENIED = Evidence.DENIED
export { DENIED }
export const denials = Evidence.denials

/**
 * The tools an unattended session is offered, by name: the research team's own, and core's that ask nobody. Named one
 * by one, so an MCP server called `library` cannot slip its tools in by prefix.
 */
export const OFFERED: ReadonlySet<string> = new Set([
  ...["find", "add", "add_many", "standing", "outline", "read", "grep", "search", "cites"].map(
    (name) => `library_${name}`,
  ),
  ...["quote", "compute", "claim", "gap", "dispute", "stands", "thin", "check"].map((name) => `evidence_${name}`),
  ...["protocol", "claims", "status", "answer"].map((name) => `research_${name}`),
  "subagent",
  "message_parent",
  "todowrite",
  "skill",
  "read",
  "glob",
  "grep",
  // Code Mode: each call its program makes passes this same check.
  "execute",
])

export const offered = (tool: string) => OFFERED.has(tool)

export type Denial = Evidence.Denial

export const reason = (action: string, resources: readonly string[]) =>
  `Nobody is present to approve ${action}${resources.length === 0 ? "" : ` (${resources.join(", ")})`} in this unattended research run, so it was not done. The record keeps the denial: if it leaves a sub-question unanswered, record a gap that says so.`

const refusal = (tool: string) =>
  tool === "question"
    ? "Nobody is present to answer a question in this unattended research run. Decide for yourself, and state the assumption in the protocol's plan or in a gap; the record keeps that you asked."
    : `${tool} is not offered in an unattended research run: its agents search, add and read sources through the library tools, and nobody is present to approve anything else. The record keeps the refusal; if it leaves a sub-question unanswered, record a gap that says so.`

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/**
 * A host that names this machine or a private network: loopback, link-local (cloud metadata), private ranges, unique
 * local IPv6, and names that resolve only locally. Names are not resolved, so a public name that resolves to a private
 * address is not caught here.
 */
export function local(href: string): boolean {
  const host = hostnameOf(href)
  if (host === undefined) return true
  if (host === "" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true
  if (host.endsWith(".internal") || (!host.includes(".") && isIP(host) === 0)) return true
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number) as [number, number]
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (isIP(host) === 6) {
    // An IPv4-mapped or -compatible address, or NAT64's, which URL writes in hex: ::ffff:7f00:1 is 127.0.0.1.
    const embedded = host.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (embedded) {
      const [high, low] = [parseInt(embedded[1]!, 16), parseInt(embedded[2]!, 16)]
      return local(`http://${high >> 8}.${high & 255}.${low >> 8}.${low & 255}/`)
    }
    return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
  }
  return false
}

/** A URL's host name, lower case, without brackets or a trailing dot; undefined when it is no URL. */
function hostnameOf(href: string) {
  try {
    return new URL(href).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "")
  } catch {
    return undefined
  }
}

/** Every address a host name resolves to. */
export type Lookup = (hostname: string) => Promise<readonly string[]>

const systemLookup: Lookup = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true }).then((found) => found.map((item) => item.address))

/** How long a host name may take to resolve before the request is denied. */
const LOOKUP_MS = 5_000

/**
 * True when any of `hrefs` names, or resolves to, this machine or a private network. A public name that resolves to a
 * private address is caught here, by resolving it; a name that cannot be resolved in time counts as local, so the
 * request is denied. A server that answers with another address between this lookup and the fetch's own (DNS
 * rebinding) is not caught.
 */
export const reachesLocal = (hrefs: readonly string[], lookup: Lookup = systemLookup) =>
  Effect.forEach(
    hrefs,
    (href) => {
      if (local(href)) return Effect.succeed(true)
      const host = hostnameOf(href)!
      if (isIP(host) !== 0) return Effect.succeed(false)
      return Effect.tryPromise(() => lookup(host)).pipe(
        Effect.timeout(LOOKUP_MS),
        Effect.map(
          (addresses) =>
            addresses.length === 0 ||
            addresses.some((address) => local(isIP(address) === 6 ? `http://[${address}]/` : `http://${address}/`)),
        ),
        Effect.orElseSucceed(() => true),
      )
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.map((each) => each.some(Boolean)))

export const install = Effect.fn("ResearchUnattended.install")(function* (
  ctx: Pick<Context, "permission" | "session" | "tool">,
  store: () => Store.Store,
  options: { readonly lookup?: Lookup } = {},
) {
  const get = (sessionID: Session.ID) => ctx.session.get({ sessionID })
  /** The session's own metadata, which its subagents inherit. A session that cannot be read is not unattended. */
  const isMarked = (sessionID: Session.ID) =>
    get(sessionID).pipe(
      Effect.map((session) => unattended(session.metadata)),
      Effect.orElseSucceed(() => false),
    )

  // A tool may ask whether it would be denied before it asks (`assertNotDenied`), and then ask: one denial is kept.
  const kept = new Set<string>()
  /** Keeps a denial in the record. Keeping it never fails the request: the denial stands either way. */
  const keep = (sessionID: Session.ID, call: string | undefined, denial: Denial) =>
    Effect.gen(function* () {
      const key = JSON.stringify([sessionID, call ?? randomBytes(8).toString("hex"), denial.action, denial.resources])
      if (kept.has(key)) return
      const run = yield* resolveRun(store, sessionID, (id) => Effect.map(get(id), (session) => session.parentID))
      const actor: Receipt.Actor = {
        program: PROGRAM,
        key: `denied:${randomBytes(8).toString("hex")}`,
        skills: sources(denial.agent),
        context: {
          run,
          session: sessionID,
          message: "none",
          call: call ?? "none",
          initiator: { voice: "agent", id: denial.agent },
        },
      }
      yield* Effect.sync(() => {
        Receipt.commit(store(), actor, Receipt.now(actor), stored(DENIED, denial, { denied: true }), [])
        kept.add(key)
        if (kept.size > 4096) kept.delete(kept.values().next().value!)
      })
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("research could not keep a denial in the record", { cause })),
    )

  yield* ctx.permission.hook("evaluate", (event) =>
    event.effect === "deny" || (event.effect === "allow" && event.action !== "webfetch")
      ? Effect.void
      : Effect.gen(function* () {
          if (!(yield* isMarked(event.sessionID))) return
          // A config that allows every fetch still does not reach this machine or its network from an unattended run,
          // by address or by a name that resolves to one.
          const near = event.action === "webfetch" && (yield* reachesLocal(event.resources, options.lookup))
          if (event.effect === "allow" && !near) return
          if (event.action === "webfetch" && record(event.metadata) && event.metadata.gate === GATE.gate && !near) {
            event.effect = "allow"
            return
          }
          event.effect = "deny"
          event.message = reason(event.action, event.resources)
          yield* keep(event.sessionID, event.source?.id, {
            action: event.action,
            resources: [...event.resources],
            agent: event.agent ?? "unknown",
            reason: event.message,
          })
        }),
  )

  // An unattended session is offered the research team's tools only.
  const prune = (event: { readonly sessionID: Session.ID; tools: Record<string, unknown> }) =>
    Object.keys(event.tools).every(offered)
      ? Effect.void
      : Effect.map(isMarked(event.sessionID), (yes) => {
          if (yes) for (const name of Object.keys(event.tools)) if (!offered(name)) delete event.tools[name]
        })
  yield* ctx.session.hook("context", prune)
  yield* ctx.session.hook("generate", prune)
  yield* ctx.tool.hook("execute.before", (event) =>
    offered(event.tool)
      ? Effect.void
      : Effect.gen(function* () {
          if (!(yield* isMarked(event.sessionID))) return
          const message = refusal(event.tool)
          yield* keep(event.sessionID, event.id, {
            action: event.tool,
            resources: [],
            agent: event.agent,
            reason: message,
          })
          return yield* Effect.fail(new Tool.Error({ message }))
        }),
  )
})

/**
 * The plugin core registers last (in `ResearchCapture`), so its permission hook runs after every other plugin's and
 * its tool hook refuses what earlier transforms added.
 */
export const make = (options: { readonly lookup?: Lookup } = {}) =>
  Plugin.define({
    id: "opencode.research.unattended",
    effect: Effect.fn("ResearchUnattendedPlugin")(function* (ctx) {
      const handle = ResearchRecordHandle.handle(ctx.location.directory, ctx.location.project.id)
      yield* Effect.addFinalizer(() => Effect.sync(handle.release))
      yield* install(ctx, () => handle.get()!, options)
    }),
  })

export const plugin = make()
