import { describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import type { Tool } from "@opencode/schema/tool"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { OrchestratorPlugin } from "@opencode/core/plugin/orchestrator"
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

const parentID = Session.ID.make("ses_orchestrator_parent")
const childID = Session.ID.make("ses_orchestrator_child")

/** Installs core's agents, then the orchestrator, against the real agent state and a stub session domain. */
const install = Effect.fnUntraced(function* (modelTiers?: string[]) {
  const agent = yield* Agent.Service
  const tools = new Map<string, Tool.Info>()
  const sent: { sessionID: string; text: string; delivery?: string; metadata?: unknown }[] = []
  const hooks: ((event: SessionContext) => Effect.Effect<void>)[] = []
  const context = host({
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
      // SAFETY: the tool reads only parentID.
      get: (input) =>
        Effect.succeed({ id: input.sessionID, parentID: input.sessionID === childID ? parentID : undefined }) as never,
      synthetic: (input) => Effect.sync(() => void sent.push(input)) as never,
      // SAFETY: the plugin registers only the context hook.
      hook: ((name: string, callback: (event: SessionContext) => Effect.Effect<void>) =>
        Effect.sync(() => {
          if (name === "context") hooks.push(callback)
          return { dispose: Effect.void }
        })) as never,
    },
  })
  yield* AgentPlugin.Plugin.effect(context)
  yield* OrchestratorPlugin.Plugin.effect(context)
  yield* OrchestratorPlugin.Tiers.effect(context).pipe(
    Effect.provideService(
      Config.Service,
      // SAFETY: Tiers reads only the config entries.
      Config.Service.of({
        entries: () =>
          Effect.succeed(
            modelTiers === undefined ? [] : [{ type: "document", info: { experimental: { model_tiers: modelTiers } } }],
          ),
      } as never),
    ),
  )
  return { agent, tools, sent, hooks }
})

const call = (tool: Tool.Info, sessionID: Session.ID, message: string) =>
  // SAFETY: the test calls the tool with the context fields it reads.
  (tool.execute as (input: unknown, context: unknown) => Effect.Effect<unknown, unknown>)(
    { message },
    { sessionID, agent: "explore", messageID: "msg_1", id: "call_1", progress: () => Effect.void },
  )

describe("OrchestratorPlugin", () => {
  it.effect("makes the orchestrator the default agent, ahead of Build", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      const selected = yield* agent.select()
      expect(selected.id).toBe(OrchestratorPlugin.ID)
      expect((yield* agent.list())[0]?.id).toBe(OrchestratorPlugin.ID)
      // Build is untouched and still a primary agent the user can pick.
      expect((yield* agent.get(Agent.defaultID))?.mode).toBe("primary")
    }),
  )

  it.effect("delegates changes: no edits, subagents allowed, messaging only for subagents", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      const info = (yield* agent.get(OrchestratorPlugin.ID))!
      expect(info.mode).toBe("primary")
      // The prompt is added beside core's base prompt by the context hook, not as a replacement for it.
      expect(info.system).toBeUndefined()
      expect(Permission.evaluate("edit", "src/a.ts", info.permissions).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "general", info.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", "/project/a.ts", info.permissions).effect).toBe("allow")
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", info.permissions).effect).toBe("deny")
      const explore = (yield* agent.get(Agent.ID.make("explore")))!
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", explore.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "*", explore.permissions).effect).toBe("deny")
      const general = (yield* agent.get(Agent.ID.make("general")))!
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", general.permissions).effect).toBe("allow")
    }),
  )

  const ref = (id: string) => ({ id: Model.ID.make(id), providerID: Provider.ID.make("anthropic") })
  const models = Effect.fnUntraced(function* (agent: Agent.Interface) {
    return Object.fromEntries(
      yield* Effect.forEach(["orchestrator", "general", "explore"], (id) =>
        agent.get(Agent.ID.make(id)).pipe(Effect.map((info) => [id, info?.model] as const)),
      ),
    )
  })

  it.effect("defaults to Sonnet leading and Haiku for subagents", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      expect(yield* models(agent)).toEqual({
        orchestrator: ref("claude-sonnet-5-5"),
        general: ref("claude-haiku-5-5"),
        explore: ref("claude-haiku-5-5"),
      })
    }),
  )

  it.effect("swaps the chain from config: opus > sonnet > haiku", () =>
    Effect.gen(function* () {
      const { agent } = yield* install([
        "anthropic/claude-opus-5-5",
        "anthropic/claude-sonnet-5-5",
        "anthropic/claude-haiku-5-5",
      ])
      expect(yield* models(agent)).toEqual({
        orchestrator: ref("claude-opus-5-5"),
        general: ref("claude-sonnet-5-5"),
        explore: ref("claude-haiku-5-5"),
      })
    }),
  )

  it.effect("fills missing tiers from the one above, and skips malformed entries", () =>
    Effect.sync(() => {
      const fable = ref("claude-fable-5-2")
      expect(OrchestratorPlugin.tiers(["anthropic/claude-fable-5-2"])).toEqual([fable, fable, fable])
      const opus = ref("claude-opus-5-5")
      expect(OrchestratorPlugin.tiers(["opus", "anthropic/claude-opus-5-5", "anthropic/"])).toEqual([opus, opus, opus])
      expect(OrchestratorPlugin.tiers(["nonsense"])).toEqual(OrchestratorPlugin.tiers(undefined))
    }),
  )

  it.effect("delivers a subagent's message to its parent as a steer, fenced as a subagent message", () =>
    Effect.gen(function* () {
      const { tools, sent } = yield* install()
      const tool = tools.get(OrchestratorPlugin.MESSAGE_PARENT)!
      expect(tool.output).toBeDefined()
      const result = (yield* call(tool, childID, "Two configs disagree: which one wins?")) as {
        output: unknown
      }
      expect(result.output).toEqual({ parentSessionID: parentID, delivered: true })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        sessionID: parentID,
        delivery: "steer",
        metadata: { source: "subagent-message", childID, agent: "explore" },
      })
      expect(sent[0]!.text).toBe(
        OrchestratorPlugin.render({
          sessionID: childID,
          agent: "explore",
          message: "Two configs disagree: which one wins?",
        }),
      )
      expect(sent[0]!.text).toContain(`To reply, call subagent with sessionID "${childID}".`)
    }),
  )

  it.effect("refuses from a session with no parent", () =>
    Effect.gen(function* () {
      const { tools, sent } = yield* install()
      const exit = yield* Effect.exit(call(tools.get(OrchestratorPlugin.MESSAGE_PARENT)!, parentID, "hello"))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(sent).toHaveLength(0)
    }),
  )

  const request = (sessionID: Session.ID, agent: string, system: string) =>
    ({
      sessionID,
      agent,
      model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
      system: [{ type: "text", text: system }],
      messages: [],
      options: {},
      tools: {
        read: { description: "", input: {} },
        subagent: { description: "", input: { properties: { model: { description: "NEVER set this" } } } },
        [OrchestratorPlugin.MESSAGE_PARENT]: { description: "", input: {} },
      },
    }) as unknown as SessionContext

  it.effect("adds its prompt after core's base prompt, once, keeping an agent's own addition last", () =>
    Effect.gen(function* () {
      const { hooks } = yield* install()
      const base = SessionSystemPrompt.make(["read", "subagent", OrchestratorPlugin.MESSAGE_PARENT])
      const head = `${base}\n\n${OrchestratorPlugin.PROMPT}`
      const plain = request(parentID, OrchestratorPlugin.ID, base)
      yield* Effect.forEach(hooks, (hook) => hook(plain))
      expect(plain.system[0]!.text).toBe(head)
      // A request whose system is reused must not get the prompt twice.
      yield* Effect.forEach(hooks, (hook) => hook(plain))
      expect(plain.system[0]!.text).toBe(head)
      const lead = request(parentID, OrchestratorPlugin.ID, "Lead the research.")
      yield* Effect.forEach(hooks, (hook) => hook(lead))
      expect(lead.system[0]!.text).toBe(`${head}\n\nLead the research.`)
      const build = request(parentID, "build", base)
      yield* Effect.forEach(hooks, (hook) => hook(build))
      expect(build.system[0]!.text).toBe(base)
      // Only the orchestrator is told it may pick a subagent's model, up the ladder to Fable 5.2.
      const describe = (request: SessionContext) =>
        (request.tools.subagent!.input as { properties: { model: { description: string } } }).properties.model
          .description
      expect(describe(plain)).toBe(OrchestratorPlugin.MODEL_DESCRIPTION)
      expect(describe(plain)).toContain("anthropic/claude-fable-5-2")
      expect(describe(build)).toBe("NEVER set this")
    }),
  )

  it.effect("offers message_parent only to a session that has a parent", () =>
    Effect.gen(function* () {
      const { hooks } = yield* install()
      const root = request(parentID, "build", "")
      const child = request(childID, "explore", "")
      yield* Effect.forEach(hooks, (hook) => Effect.andThen(hook(root), hook(child)))
      expect(Object.keys(root.tools)).toEqual(["read", "subagent"])
      expect(Object.keys(child.tools)).toEqual(["read", "subagent", OrchestratorPlugin.MESSAGE_PARENT])
    }),
  )
})
