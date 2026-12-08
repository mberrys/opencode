import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import type { Tool } from "@opencode/schema/tool"
import type { SessionContext, SessionGenerate, SessionModelResolve } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { ConsultPlugin } from "@opencode/core/plugin/consult"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "./host"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node]), [
    Global.node.replace(
      Layer.succeed(Global.Service, Global.Service.of(Global.make({ data: "/d", config: "/c", tmp: "/t" }))),
    ),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
    ),
  ]) as unknown as Layer.Layer<unknown, never>,
)

const sessionID = Session.ID.make("ses_consult")
const ref = (providerID: string, id: string) => ({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })
const MISTRAL = ["mistral/mistral-large-4"]

type Reply = { text: string; output?: number } | { fail: unknown }

/** Installs the plugin against stub session hooks; `session.generate` runs the registered hooks the way core does. */
const install = Effect.fnUntraced(function* (consultModel: unknown, replies: Reply[] = []) {
  const agent = yield* Agent.Service
  const tools = new Map<string, Tool.Info>()
  const context: ((event: SessionContext) => Effect.Effect<void>)[] = []
  const resolve: ((event: SessionModelResolve) => Effect.Effect<void>)[] = []
  const generate: ((event: SessionGenerate) => Effect.Effect<void>)[] = []
  const sent: { prompt: string; model: unknown; maxTokens: unknown }[] = []
  const plugin = host({
    agent: agentHost(agent),
    tool: {
      // SAFETY: the plugin only adds one tool.
      transform: (callback) =>
        Effect.sync(() => callback({ add: (tool: Tool.Info) => void tools.set(tool.name, tool) } as never)) as never,
      reload: () => Effect.die("unused tool.reload"),
      list: () => Effect.die("unused tool.list"),
      hook: () => Effect.die("unused tool.hook"),
    },
    session: {
      hook: ((name: string, callback: never) =>
        Effect.sync(() => {
          if (name === "context") context.push(callback)
          if (name === "experimental.model.resolve") resolve.push(callback)
          if (name === "generate") generate.push(callback)
          return { dispose: Effect.void }
        })) as never,
      generate: ((input: { sessionID: Session.ID; prompt: string }) =>
        Effect.gen(function* () {
          const resolving = {
            sessionID: input.sessionID,
            agent: "general",
            kind: "generate",
            model: ref("mistral", "x"),
          }
          yield* Effect.forEach(resolve, (hook) => hook(resolving as never))
          const request = { sessionID: input.sessionID, options: {} as Record<string, unknown> }
          yield* Effect.forEach(generate, (hook) => hook(request as never))
          sent.push({ prompt: input.prompt, model: resolving.model, maxTokens: request.options.maxTokens })
          const reply = replies.shift() ?? { text: "Check the edge case first." }
          if ("fail" in reply) return yield* Effect.fail(reply.fail)
          return {
            text: reply.text,
            tokens: { input: 1000, output: reply.output ?? 120, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.01,
          }
        })) as never,
    },
  })
  yield* AgentPlugin.Plugin.effect(plugin)
  yield* ConsultPlugin.Plugin.effect(plugin).pipe(
    Effect.provideService(
      Config.Service,
      // SAFETY: the plugin reads only the config entries.
      Config.Service.of({
        entries: () => Effect.succeed([{ type: "document", info: { experimental: { consult_model: consultModel } } }]),
      } as never),
    ),
  )
  return { agent, tools, tool: tools.get(ConsultPlugin.NAME)!, context, sent }
})

/** Runs the context hook for a step on a model, as the Session does before each request. */
const step = (hooks: ((event: SessionContext) => Effect.Effect<void>)[], model: ReturnType<typeof ref>) =>
  Effect.gen(function* () {
    const event = {
      sessionID,
      agent: "general",
      model,
      system: [],
      messages: [],
      options: {},
      tools: { read: { description: "", input: {} }, [ConsultPlugin.NAME]: { description: "", input: {} } },
    } as unknown as SessionContext
    yield* Effect.forEach(hooks, (hook) => hook(event))
    return Object.keys(event.tools)
  })

type Result = {
  output: { advisor: string; ok: boolean; code?: string; truncated: boolean; used: number; remaining: number }
  content: string
}
const call = (tool: Tool.Info, input: { question?: string } = {}, messageID = "msg_1") =>
  // SAFETY: the test calls the tool with the context fields it reads.
  (tool.execute as (input: unknown, context: unknown) => Effect.Effect<Result, unknown>)(input, {
    sessionID,
    agent: "general",
    messageID,
    id: "call_1",
    progress: () => Effect.void,
  })

describe("ConsultPlugin", () => {
  it.effect("picks the configured advisor on the step's own provider, above the model doing the work", () =>
    Effect.sync(() => {
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-medium-3"), MISTRAL)).toEqual(
        ref("mistral", "mistral-large-4"),
      )
      // One entry per provider: a Bedrock step takes the Bedrock entry.
      const list = ["mistral/mistral-large-4", "amazon-bedrock/us.anthropic.claude-opus-5-5"]
      expect(ConsultPlugin.advisorFor(ref("amazon-bedrock", "us.anthropic.claude-haiku-5-5"), list)?.id).toBe(
        Model.ID.make("us.anthropic.claude-opus-5-5"),
      )
      // Claude models wrapped by another provider are ranked: never sideways or down.
      expect(ConsultPlugin.advisorFor(ref("amazon-bedrock", "us.anthropic.claude-fable-5-2"), list)).toBeUndefined()
      // Anthropic steps belong to the native advisor tool.
      expect(
        ConsultPlugin.advisorFor(ref("anthropic", "claude-haiku-5-5"), ["anthropic/claude-opus-5-5"]),
      ).toBeUndefined()
      // Off by default, off with false, none for a provider without an entry, never the same model.
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-medium-3"), undefined)).toBeUndefined()
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-medium-3"), false)).toBeUndefined()
      expect(ConsultPlugin.advisorFor(ref("openai", "gpt-5"), MISTRAL)).toBeUndefined()
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-large-4"), MISTRAL)).toBeUndefined()
    }),
  )

  it.effect("offers the tool only to steps it serves, and lets explore use it", () =>
    Effect.gen(function* () {
      const { agent, context } = yield* install(MISTRAL)
      expect(yield* step(context, ref("mistral", "mistral-medium-3"))).toEqual(["read", ConsultPlugin.NAME])
      // Never beside the native advisor.
      expect(yield* step(context, ref("anthropic", "claude-haiku-5-5"))).toEqual(["read"])
      expect(yield* step(context, ref("openai", "gpt-5"))).toEqual(["read"])
      const explore = (yield* agent.get(Agent.ID.make("explore")))!
      expect(Permission.evaluate(ConsultPlugin.NAME, "*", explore.permissions).effect).toBe("allow")
    }),
  )

  it.effect("asks the advisor model on the session's context, capped, and returns its advice", () =>
    Effect.gen(function* () {
      const { tool, context, sent } = yield* install(MISTRAL)
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const result = yield* call(tool, { question: "I found X, you said Y. Which wins?" })
      expect(result.content).toBe("Check the edge case first.")
      expect(result.output).toEqual({
        advisor: "mistral/mistral-large-4",
        ok: true,
        truncated: false,
        used: 1,
        remaining: ConsultPlugin.MAX_PER_SESSION - 1,
      })
      expect(sent).toHaveLength(1)
      expect(sent[0]!.model).toEqual(ref("mistral", "mistral-large-4"))
      expect(sent[0]!.maxTokens).toBe(ConsultPlugin.MAX_TOKENS)
      expect(sent[0]!.prompt).toContain("Advisor:")
      expect(sent[0]!.prompt).toContain("The assistant asks: I found X, you said Y. Which wins?")
      expect(sent[0]!.prompt).toContain(`under ${ConsultPlugin.WORDS} words`)
    }),
  )

  it.effect("marks advice the cap cut off", () =>
    Effect.gen(function* () {
      const { tool, context } = yield* install(MISTRAL, [{ text: "Long advice", output: ConsultPlugin.MAX_TOKENS }])
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const result = yield* call(tool)
      expect(result.output.truncated).toBe(true)
      expect(result.content).toBe(`Long advice\n[Advice cut at ${ConsultPlugin.MAX_TOKENS} tokens.]`)
    }),
  )

  it.effect("stops at the per-step and per-session caps without failing the step", () =>
    Effect.gen(function* () {
      const { tool, context, sent } = yield* install(MISTRAL)
      yield* step(context, ref("mistral", "mistral-medium-3"))
      for (let n = 0; n < ConsultPlugin.MAX_PER_STEP; n++) expect((yield* call(tool)).output.ok).toBe(true)
      const over = yield* call(tool)
      expect(over.output.code).toBe("max_uses_exceeded")
      expect(over.content).toBe(ConsultPlugin.unavailable("max_uses_exceeded"))
      for (let n = ConsultPlugin.MAX_PER_STEP; n < ConsultPlugin.MAX_PER_SESSION; n++)
        expect((yield* call(tool, {}, `msg_${n}`)).output.ok).toBe(true)
      const spent = yield* call(tool, {}, "msg_last")
      expect(spent.output).toMatchObject({ code: "budget_spent", used: ConsultPlugin.MAX_PER_SESSION, remaining: 0 })
      expect(sent).toHaveLength(ConsultPlugin.MAX_PER_SESSION)
    }),
  )

  it.effect("turns a failed consult into advice to carry on", () =>
    Effect.gen(function* () {
      const { tool, context } = yield* install(MISTRAL, [
        { fail: { _tag: "SessionRunnerModel.ModelUnavailableError" } },
        { fail: new Error("overloaded") },
        { text: "   " },
      ])
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const missing = yield* call(tool, {}, "msg_a")
      expect(missing.output).toMatchObject({ ok: false, code: "model_not_found", used: 1 })
      expect(missing.content).toBe("Advisor unavailable (model_not_found). Continue without advice.")
      expect((yield* call(tool, {}, "msg_b")).output.code).toBe("unavailable")
      expect((yield* call(tool, {}, "msg_c")).output.code).toBe("unavailable")
    }),
  )

  it.effect("adds nothing when no outside advisor is configured", () =>
    Effect.gen(function* () {
      expect((yield* install(undefined)).tools.size).toBe(0)
      const off = yield* install(false)
      expect(off.tools.size).toBe(0)
      expect(off.context).toHaveLength(0)
    }),
  )

  it.effect("answers not_configured for a session it has not seen a step of", () =>
    Effect.gen(function* () {
      const { tool, sent } = yield* install(MISTRAL)
      expect((yield* call(tool)).output.code).toBe("not_configured")
      expect(sent).toHaveLength(0)
    }),
  )
})
