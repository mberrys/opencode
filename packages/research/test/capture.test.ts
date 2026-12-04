import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Receipt } from "@opencode/research-library"
import { Replay, Store } from "@opencode/research-store"
import { Effect, Exit, Scope } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Capture } from "../src/capture.js"
import { Evidence } from "../src/evidence.js"
import { Tools } from "../src/tools.js"

setDefaultTimeout(30_000)

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const directory = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "research-capture-"))
  made.push(dir)
  return dir
}

let calls = 0
const call = (session: string, run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "research" } },
})

const plan = (effort: "fast" | "standard" | "deep") => ({
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort,
})

const model = (bytes: string, response?: string) => ({
  provider: "fake",
  model: "fake-1",
  request: new TextEncoder().encode(bytes),
  ...(response === undefined ? {} : { response: new TextEncoder().encode(response) }),
})

describe("budgets", () => {
  test("a deep run is the run the gates were sized for: 8 x 12 sources, 3 passes, 60 min, 500 calls, 25M tokens", () => {
    expect(Evidence.budgets("deep")).toEqual({
      subquestions: 8,
      sourcesPerSubquestion: 12,
      readFullText: true,
      gapRounds: 3,
      minutes: 60,
      modelCalls: 500,
      inputTokens: 25_000_000,
    })
  })

  test("status counts the run's captured model calls and minutes, and says when the budget is spent", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const at = Date.parse(store.graph().ofKind("receipt").at(-1)!.revision.body.at.started)
    expect(Evidence.status(store.graph(), started.run, new Date(at)).budget).toEqual({
      minutes: { used: 0, limit: 10 },
      modelCalls: { used: 0, limit: 60 },
      over: false,
    })
    for (let n = 0; n < 60; n += 1)
      Receipt.model(store, call("session-reader", started.run), new Date(at).toISOString(), model(`r${n}`, `a${n}`))
    // A call in another run is not this run's.
    Receipt.model(store, call("session-other", "run-other"), new Date(at).toISOString(), model("x", "y"))
    expect(Evidence.status(store.graph(), started.run, new Date(at)).budget).toMatchObject({
      modelCalls: { used: 60, limit: 60 },
      over: true,
    })
    expect(Evidence.status(store.graph(), started.run, new Date(at + 11 * 60_000)).budget.minutes).toEqual({
      used: 11,
      limit: 10,
    })
  })
})

describe("model-call capture", () => {
  test("a model receipt stores the exact bytes, verifies, and replays from its stored response", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const ok = Receipt.model(store, call("session-lead", "run-1"), new Date().toISOString(), model("{}", "data: hi"))
    const failed = Receipt.model(store, call("session-lead", "run-1"), new Date().toISOString(), {
      ...model("{}"),
      error: "http-503",
    })
    const graph = store.graph()
    const step = graph.get(ok.receipt, "receipt").body.step
    expect(step).toMatchObject({ kind: "model", provider: "fake", model: "fake-1" })
    if (step.kind !== "model" || step.response === "none") throw new Error("expected a stored response")
    expect(new TextDecoder().decode(store.readBlob(step.response.digest))).toBe("data: hi")
    expect(graph.get(failed.receipt, "receipt").body).toMatchObject({
      step: { response: "none" },
      outcome: { status: "failed", error: "http-503" },
    })
    expect(store.verify().ok).toBe(true)
    const replayed = Replay.run(store, { run: "run-1" })
    expect(replayed.entries.find((entry) => entry.receipt.objectId === ok.receipt.objectId)).toMatchObject({
      status: "match",
      detail: "answered from the stored response, with no model call",
    })
  })

  /** Runs the capture plugin against a fake host and returns its two hooks. */
  async function plugin(dir: string, parents: Record<string, string> = {}) {
    const hooks: Record<string, (event: any) => Effect.Effect<void>> = {}
    const ctx = {
      location: { directory: dir, project: { id: "project-1" } },
      session: {
        hook: (name: string, callback: (event: any) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks[name] = callback
            return {}
          }),
        get: ({ sessionID }: { sessionID: string }) => Effect.succeed({ parentID: parents[sessionID] }),
      },
    }
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(Capture.effect(ctx as never).pipe(Scope.provide(scope)) as Effect.Effect<unknown>)
    const send = async (sessionID: string, body: string, response: Response) => {
      const event = {
        sessionID,
        agent: "reader",
        model: { id: "fake-1", providerID: "fake" },
        kind: "primary",
        request: new Request("https://model.test/v1/chat", { method: "POST", body }),
      }
      await Effect.runPromise(hooks["http.request"]!(event))
      const after = { ...event, response }
      await Effect.runPromise(hooks["http.response"]!(after))
      // The model call reads the response the hook handed on.
      return await after.response.text()
    }
    return { send, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

  test("keeps every call of a session in a research run, child sessions included, and passes the stream on whole", async () => {
    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("deep"))
    const host = await plugin(dir, { "session-reader": "session-lead" })

    expect(await host.send("session-lead", '{"n":1}', new Response("data: one\n\n"))).toBe("data: one\n\n")
    expect(await host.send("session-reader", '{"n":2}', new Response("data: two\n\n"))).toBe("data: two\n\n")
    expect(await host.send("session-reader", '{"n":3}', new Response("busy", { status: 503 }))).toBe("busy")
    await settle()

    const receipts = store
      .graph()
      .inRun(started.run)
      .flatMap((entry) =>
        entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model" ? [entry.revision] : [],
      )
    expect(receipts.map((item) => item.context !== "none" && item.context.session)).toEqual([
      "session-lead",
      "session-reader",
      "session-reader",
    ])
    const bodies = receipts.map((item) => {
      const step = item.body.step
      if (step.kind !== "model") throw new Error("not a model step")
      return new TextDecoder().decode(store.readBlob(step.request.digest))
    })
    expect(bodies).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
    expect(receipts.at(-1)!.body.outcome).toEqual({ status: "failed", error: "http-503" })
    expect(Evidence.status(store.graph(), started.run).budget.modelCalls).toEqual({ used: 3, limit: 500 })
    expect(store.verify().ok).toBe(true)
    await host.close()
  })

  test("keeps nothing for a session outside any run, and never creates a record", async () => {
    const empty = directory()
    const host = await plugin(empty)
    expect(await host.send("session-x", "{}", new Response("ok"))).toBe("ok")
    await settle()
    expect(fs.existsSync(path.join(empty, ".research"))).toBe(false)
    await host.close()

    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    Evidence.protocol(store, call("session-lead"), plan("fast"))
    const other = await plugin(dir)
    await other.send("session-unrelated", "{}", new Response("ok"))
    await settle()
    expect(
      store
        .graph()
        .ofKind("receipt")
        .filter((entry) => entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model"),
    ).toHaveLength(0)
    await other.close()
  })
})
