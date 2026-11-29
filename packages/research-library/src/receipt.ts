export * as Receipt from "./receipt.js"

import { Canonical, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store, StoreError } from "@opencode/research-store"
import { randomBytes } from "node:crypto"

/** Who is acting: the program that writes measurements, and the context of the call that asked for them. */
export interface Actor {
  /** The program's id, such as `research@2.3.0`. */
  readonly program: string
  readonly context: ResearchRecord.Context
  /** Names the tool call, so a retry of it replays its commit instead of writing twice. */
  readonly key?: string
  readonly now?: () => Date
}

export interface Tool {
  readonly tool: string
  readonly version: string
  /** Searches and fetches are `stored`: the library they ran against changes, so replay answers from their output. */
  readonly replay: "rerun" | "stored"
  readonly input: unknown
  readonly output: unknown
  readonly schema: { readonly input: string; readonly output: string }
}

/**
 * How many times a commit refused with `writer-busy` is made in all. Each attempt waits the store's busy timeout for
 * the lock, so at the default 2 s a tool call waits up to about 6 s before it fails. Separate processes writing one
 * record queue for one lock, and one slow commit can hold the last writer in line past a single timeout.
 */
export const COMMIT_ATTEMPTS = 3

export interface Written extends Store.Committed {
  /** How many times the commit was made: 1 unless another writer held the lock past the busy timeout. */
  readonly attempts: number
}

/**
 * Commits `request`, making it again while the store refuses it with `writer-busy`, up to `attempts` times in all; the
 * last refusal is thrown. A commit refused at the lock wrote nothing, and the handle still holds the bytes it admitted,
 * so the same request is sent again. It is never rebuilt: a rebuilt receipt has a new id, and only the same revisions
 * replay a commit that landed.
 */
export function write(
  store: Pick<Store.Store, "commit">,
  request: Store.CommitRequest,
  attempts = COMMIT_ATTEMPTS,
): Written {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { ...store.commit(request), attempts: attempt }
    } catch (error) {
      if ((error as Partial<StoreError> | undefined)?.code !== "writer-busy" || attempt >= attempts) throw error
    }
  }
}

/** A new object id: `<kind>-<16 hex>`. The random part is what a short address abbreviates. */
export function objectId(kind: ResearchRecord.Kind) {
  return `${kind}-${randomBytes(8).toString("hex")}`
}

/** A program revision of `kind` in the store's project, written in the actor's context. */
export function program<K extends ResearchRecord.Kind>(
  store: Store.Reader,
  actor: Actor,
  kind: K,
  body: unknown,
  id = objectId(kind),
) {
  return ResearchRecord.create({
    projectId: store.projectId,
    kind,
    schema: `${kind}@1`,
    objectId: id,
    parent: "none",
    author: { voice: "program", id: actor.program },
    context: actor.context,
    body,
  }) as ResearchRecord.Revision<K>
}

/**
 * Commits `revisions` with the receipt of the tool call that wrote them, in one commit, as the contract requires. The
 * call's input and output are stored as files the receipt names.
 */
export function commit(
  store: Store.Store,
  actor: Actor,
  started: string,
  tool: Tool,
  revisions: readonly ResearchRecord.Revision[],
) {
  const input = store.admit(new TextEncoder().encode(Canonical.json(tool.input))).digest
  const output = store.admit(new TextEncoder().encode(Canonical.json(tool.output))).digest
  const receipt = program(store, actor, "receipt", {
    at: { started, ended: now(actor) },
    step: {
      kind: "tool",
      tool: tool.tool,
      version: tool.version,
      replay: tool.replay,
      input: { digest: input, schema: tool.schema.input },
      output: { digest: output, schema: tool.schema.output },
    },
    // The contract keeps `written` sorted, so one set of revisions has one receipt.
    written: revisions.map(ResearchRecord.refOf).toSorted(Ref.compare),
    skills: [],
    lenses: [],
    outcome: { status: "ok" },
  })
  const committed = write(store, {
    ...(actor.key === undefined ? {} : { key: actor.key }),
    revisions: [...revisions, receipt],
  })
  return {
    receipt: ResearchRecord.refOf(receipt),
    seq: committed.seq,
    replayed: committed.replayed,
    attempts: committed.attempts,
  }
}

/**
 * Commits a researcher's command, such as a ruling typed at a terminal, with the receipt that names the command and
 * stores its input. The revisions it wrote are the researcher's own; the receipt is the program's account of them.
 */
export function command(
  store: Store.Store,
  actor: Actor,
  started: string,
  input: { readonly command: string; readonly input: unknown },
  revisions: readonly ResearchRecord.Revision[],
) {
  const stored = store.admit(new TextEncoder().encode(Canonical.json(input.input))).digest
  const receipt = program(store, actor, "receipt", {
    at: { started, ended: now(actor) },
    step: { kind: "command", command: input.command, input: { digest: stored, schema: `${input.command}-input@1` } },
    written: revisions.map(ResearchRecord.refOf).toSorted(Ref.compare),
    skills: [],
    lenses: [],
    outcome: { status: "ok" },
  })
  const committed = write(store, {
    ...(actor.key === undefined ? {} : { key: actor.key }),
    revisions: [...revisions, receipt],
  })
  return { receipt: ResearchRecord.refOf(receipt), seq: committed.seq, attempts: committed.attempts }
}

export function now(actor: Actor) {
  return (actor.now?.() ?? new Date()).toISOString()
}
