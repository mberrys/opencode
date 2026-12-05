export * as Script from "./script.js"

import { CodeMode, Tool as CodeModeTool } from "@opencode/codemode"
import { Canonical, Ref, ResearchRecord } from "@opencode/research-record"
import type { Replay, Store } from "@opencode/research-store"
import { Effect, Option, Schema } from "effect"
import { Receipt } from "./receipt.js"

/**
 * Script receipts: a receipt with a `script` step (research-record@1) for any engine that runs a script and makes
 * numbered calls, each kept with its input and what it gave back. `record` knows no engine. Code Mode programs are one
 * engine (`CODEMODE`, with `codemode` to map a run and `replay` to run it again); a loop run can be another, with its
 * own engine id and its commands as the calls, and its own replay over `read`.
 */

/** One call a script made, in the order it started, with its input and what came back: a value, or an error. */
export interface Call {
  readonly tool: string
  readonly version: string
  /** A JSON value; the input's file schema is `schema.input`. */
  readonly input: unknown
  /** `{ value }` for a value (with no `value` when there was none), or the error the script saw. */
  readonly output: { readonly value?: unknown } | { readonly error: string }
}

export interface Run {
  readonly engine: { readonly id: string; readonly version: string }
  /** The script's bytes and their file schema. */
  readonly script: { readonly bytes: Uint8Array; readonly schema: string }
  readonly at: { readonly started: string; readonly ended: string }
  /** The clock the engine was given, or its start when it reads the host's. */
  readonly clock: string
  /** The seed the engine was given; `none` when it has none. */
  readonly seed: string
  readonly calls: readonly Call[]
  readonly schema: { readonly input: string; readonly output: string }
  /** The result's bytes and schema; `none` when the script recorded no result. */
  readonly result: { readonly bytes: Uint8Array; readonly schema: string } | "none"
  readonly outcome: { readonly status: "ok" } | { readonly status: "failed"; readonly error: string }
  /** Revisions the script wrote, such as an artifact holding its result, committed with the receipt. */
  readonly written?: readonly ResearchRecord.Revision[]
}

const encode = (value: unknown) => new TextEncoder().encode(Canonical.json(value))

/**
 * Commits the receipt of a script run, in one commit with what it wrote and the skills the actor works under. Every
 * call's input and output is stored as a file the receipt names, so replay can answer the calls from the record alone.
 * A call that failed keeps its error in the receipt; an error is never empty.
 */
export function record(store: Store.Store, actor: Receipt.Actor, run: Run) {
  const pinned = Receipt.skills(store, actor)
  const all = [...(run.written ?? []), ...pinned.revisions]
  const receipt = Receipt.program(store, actor, "receipt", {
    at: run.at,
    step: {
      kind: "script",
      script: { digest: store.admit(run.script.bytes).digest, schema: run.script.schema },
      engine: run.engine,
      clock: run.clock,
      seed: run.seed,
      calls: run.calls.map((call) => ({
        tool: call.tool,
        version: call.version,
        input: { digest: store.admit(encode(call.input)).digest, schema: run.schema.input },
        output:
          "error" in call.output
            ? { error: call.output.error === "" ? "failed" : call.output.error }
            : { digest: store.admit(encode(call.output)).digest, schema: run.schema.output },
      })),
      result:
        run.result === "none" ? "none" : { digest: store.admit(run.result.bytes).digest, schema: run.result.schema },
    },
    written: all.map(ResearchRecord.refOf).toSorted(Ref.compare),
    skills: pinned.pins,
    lenses: [],
    outcome: run.outcome.status === "ok" ? run.outcome : { status: "failed", error: run.outcome.error || "failed" },
  })
  const committed = Receipt.write(store, {
    ...(actor.key === undefined ? {} : { key: actor.key }),
    revisions: [...all, receipt],
  })
  return { receipt: ResearchRecord.refOf(receipt), seq: committed.seq, replayed: committed.replayed }
}

// Code Mode

/**
 * Code Mode's interpreter. The version pins both @opencode/codemode and psychoscript, the language under it, and the
 * format of the call log (`log1`): a replay in another version is unverifiable, never compared.
 */
export const CODEMODE = { id: "opencode.codemode", version: "2.3.0+psychoscript-0.2.1+log1" } as const
export const CODEMODE_SCRIPT = "codemode-script@1"
export const CODEMODE_RESULT = "codemode-result@1"
export const CODEMODE_INPUT = "codemode-call-input@1"
export const CODEMODE_OUTPUT = "codemode-call-output@1"
/** An extension call (`fetch`, `Bun`, `path`): named, with its result not logged. */
export const EXTENSION = "extension:"
const NOT_LOGGED = "not logged"
const INTERRUPTED = "interrupted"

/** A Code Mode program's run as core gives it to an `execute.after` hook (`@opencode/schema/tool` `Script`). */
export interface CodeModeRun {
  readonly code: string
  readonly started: string
  readonly calls: ReadonlyArray<
    | {
        readonly index: number
        readonly kind: "tool"
        readonly tool: string
        readonly input: unknown
        readonly result:
          | { readonly status: "success"; readonly output: unknown }
          | { readonly status: "failure"; readonly error: string }
          | { readonly status: "interrupted" }
      }
    | { readonly index: number; readonly kind: "extension"; readonly extension: string }
  >
  readonly result: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string }
}

/** A JSON value as it crosses JSON: `undefined` members dropped. `undefined` itself stays `undefined`. */
const plain = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

const resultBytes = (result: CodeModeRun["result"]) =>
  encode(result.ok ? (result.value === undefined ? { ok: true } : { ok: true, value: plain(result.value) }) : result)

/** A Code Mode run as a script receipt's `Run`, calls in the order they started. */
export function codemode(run: CodeModeRun, ended: string, version: (tool: string) => string): Run {
  return {
    engine: CODEMODE,
    script: { bytes: encode({ code: run.code }), schema: CODEMODE_SCRIPT },
    at: { started: run.started, ended },
    clock: run.started,
    seed: "none",
    calls: [...run.calls]
      .sort((left, right) => left.index - right.index)
      .map((call): Call => {
        if (call.kind === "extension")
          return { tool: `${EXTENSION}${call.extension}`, version: "1", input: {}, output: { error: NOT_LOGGED } }
        const output =
          call.result.status === "success"
            ? call.result.output === undefined
              ? {}
              : { value: plain(call.result.output) }
            : { error: call.result.status === "failure" ? call.result.error : INTERRUPTED }
        return { tool: call.tool, version: version(call.tool), input: plain(call.input) ?? {}, output }
      }),
    schema: { input: CODEMODE_INPUT, output: CODEMODE_OUTPUT },
    result: { bytes: resultBytes(run.result), schema: CODEMODE_RESULT },
    outcome: run.result.ok ? { status: "ok" } : { status: "failed", error: run.result.error || "failed" },
  }
}

const decodeScript = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code: Schema.String })))
const decodeOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ value: Schema.optional(Schema.Unknown) })),
)

/**
 * Names in a program that read the clock or randomness, which this interpreter cannot fix for a replay. A program that
 * uses one is unverifiable. The scan may miss a disguised read; that can only turn a replay into a mismatch, never a
 * false match, because a match needs the recorded result's digest.
 */
const NONDETERMINISTIC = /\b(Date|performance|crypto|globalThis|Function)\b|\bMath\s*(\.\s*random\b|\[)/

/**
 * Runs a Code Mode program again with no live tool calls: every call is answered from its log. A call is matched to
 * the first unused logged call with the same tool and input, so a program whose concurrent calls settled in another
 * order still replays; a call the log does not hold fails the program, and every logged call must be used. Gives the
 * result's bytes, or why it cannot be replayed: another engine, an extension call, `search` (its answer depends on the
 * catalog, which the record does not hold), or a read of the clock or randomness.
 */
export async function replay(
  step: Replay.ScriptStep,
  script: Uint8Array,
  read: (digest: string) => Uint8Array,
): Promise<Replay.Engine> {
  if (step.engine.id !== CODEMODE.id) return undefined
  if (step.engine.version !== CODEMODE.version)
    return { unverifiable: `recorded by ${step.engine.id} ${step.engine.version}; this is ${CODEMODE.version}` }
  const decoded = decodeScript(new TextDecoder().decode(script))
  if (Option.isNone(decoded)) return encode({ ok: false, error: "not a Code Mode script" })
  const code = decoded.value.code
  const extension = step.calls.find((call) => call.tool.startsWith(EXTENSION))
  if (extension !== undefined)
    return { unverifiable: `the script called ${extension.tool.slice(EXTENSION.length)}, whose results are not logged` }
  if (step.calls.some((call) => call.tool === "search"))
    return { unverifiable: "the script searched the tool catalog, which the record does not hold" }
  if (NONDETERMINISTIC.test(code))
    return { unverifiable: "the script reads the clock or randomness, which replay cannot fix" }

  // Each logged call, by tool and input digest, in the order it started.
  const logged = step.calls.map((call) => ({
    key: `${call.tool}\u0000${Canonical.blobDigest(read(call.input.digest))}`,
    output: call.output,
    used: false,
  }))
  const answer = (tool: string, input: unknown) => {
    const key = `${tool}\u0000${Canonical.blobDigest(encode(plain(input) ?? {}))}`
    // A freeform tool called with its one string (`tools.patch("...")`) was logged with the input object it became.
    const shorthand = (index: number) => {
      if (typeof input !== "string" || step.calls[index].tool !== tool) return false
      const text = new TextDecoder().decode(read(step.calls[index].input.digest))
      const value = Option.getOrUndefined(decodeObject(text))
      return value !== undefined && Object.values(value).length === 1 && Object.values(value)[0] === input
    }
    const found =
      logged.find((call) => !call.used && call.key === key) ??
      logged.find((call, index) => !call.used && shorthand(index))
    if (found === undefined) return Effect.fail(new Error(`replay: the log holds no call to ${tool} with this input`))
    found.used = true
    if ("error" in found.output)
      return found.output.error === INTERRUPTED ? Effect.never : Effect.fail(new Error(found.output.error))
    const output = decodeOutput(new TextDecoder().decode(read(found.output.digest)))
    if (Option.isNone(output)) return Effect.fail(new Error(`replay: the logged output of ${tool} is not readable`))
    return Effect.succeed(output.value.value)
  }

  // The tools at the paths the program called them by: `library.read` is `tools.library.read`.
  const tools: Tree = {}
  for (const name of new Set(step.calls.map((call) => call.tool))) {
    const path = name.split(".")
    const parent = path.slice(0, -1).reduce<Tree>((node, segment) => {
      const next = node[segment]
      if (next !== undefined && !CodeModeTool.isTool(next)) return next
      const made: Tree = {}
      node[segment] = made
      return made
    }, tools)
    parent[path.at(-1)!] = CodeModeTool.make({
      description: name,
      input: { type: "object" },
      output: {},
      execute: (input: unknown) => answer(name, input),
    })
  }
  const result = await Effect.runPromise(CodeMode.make({ tools }).execute(code))
  if (logged.some((call) => !call.used)) return encode({ ok: false, error: "replay: a logged call was not made" })
  return resultBytes(result.ok ? { ok: true, value: result.value } : { ok: false, error: errorOf(result.error) })
}

type Tree = { [name: string]: CodeModeTool.Tool<never> | Tree }

const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

/**
 * A failed program's error as the model was shown it: the message, then any suggestion it does not already contain.
 * Core logs a failed run's error the same way, so a replay that fails the same way has the same result.
 */
export function errorOf(error: { readonly message: string; readonly suggestions?: readonly string[] }) {
  return [error.message, ...(error.suggestions ?? []).filter((hint) => !error.message.includes(hint))].join("\n").trim()
}
