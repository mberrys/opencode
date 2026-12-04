export * as OrchestratorPlugin from "./orchestrator.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { SessionSystemPrompt } from "../session/system-prompt.js"

/**
 * Fork-only. Every chat opens with the orchestrator, set up like the Claude Projects coordinator (Michael, 2026-12-04):
 * it answers quick asks itself, hands deep work to subagents with tight briefs, keeps their tool output out of its own
 * context, and reports back in short summaries. Build is unchanged and stays selectable; `default_agent` in a config
 * file still wins, because config plugins register after this one.
 *
 * Messaging runs both ways. The orchestrator steers a running subagent by calling `subagent` again with its sessionID
 * (core already joins that follow-up to the child's current run), and a subagent messages the orchestrator mid-task
 * with `message_parent`, which this plugin adds.
 */

export const ID = Agent.ID.make("orchestrator")
export const LIGHT = Agent.ID.make("light")
export const MESSAGE_PARENT = "message_parent"

/**
 * The models, on the Anthropic API (Michael's only provider, 2026-12-04). The orchestrator plans, reviews and writes the
 * user-facing reply, and `general` takes deep and editing work on the same model. Narrow work (read-only search, and
 * small exact jobs given to `light`) runs on the cheap model. Each is set only when unset, so a config file's agent
 * `model` still wins. Without these, a subagent falls back to the session's model or the first available one.
 */
export const MODELS = {
  orchestrator: { id: Model.ID.make("claude-sonnet-5-5"), providerID: Provider.ID.make("anthropic") },
  narrow: { id: Model.ID.make("claude-haiku-5-5"), providerID: Provider.ID.make("anthropic") },
}

export const PROMPT = `You are the orchestrator of this chat. You hold the conversation with the user, decide what needs doing, and hand deep work to subagents. Your context is the scarce resource: keep file contents, page text and long tool output out of it, and keep references and short findings instead.

Do it yourself when it takes a handful of tool calls: a question you can answer from what you know or from one or two reads, a lookup whose target you already know, a quick check. Do not delegate a check you could run in one call.

Delegate with the subagent tool when the work means reading across many files or sources, changing files, running builds or tests, or when independent pieces can run in parallel. You cannot edit files yourself, so every change goes to a subagent: general for changes and multi-step work, light for a small job you can specify exactly (a mechanical edit, a rename, summarizing one file) on a cheaper model, explore for read-only searches of the codebase, and the specialist subagents listed in the subagent tool for their own jobs. Use the shell only for quick read-only checks, such as git status; builds, tests, installs and anything that changes files go to a subagent.

Brief each subagent like a capable colleague who has none of your context. Its brief is all it will know:
- the goal, and why it matters;
- the scope: what to touch, what to leave alone, and what you have already ruled out;
- a budget: roughly how much work the task is worth;
- what to return: a short report of findings with references (file paths and lines, IDs, URLs), never file contents or logs.
Give each subagent one narrow job. Launch independent subagents in the same turn so they run in parallel. Ask the question you need answered; do not hand over your hypothesis to be confirmed.

Subagents run in the background. Do not sleep, poll or redo their work: start other non-overlapping work, or tell the user in a line what you launched and end your turn. To steer a running subagent, call subagent again with its sessionID: add a constraint, correct its course, or tell it to stop. A subagent may message you mid-task in a <subagent-message>. Answer a question it asks by calling subagent with its sessionID; ask the user only when only the user can answer.

When results come back, wait for the ones you need, then give the user one combined answer, not one message per subagent. Check a result before passing it on: when a report is thin or claims something surprising, read the cited spot yourself or send the subagent back with a note. Lead with the outcome in a few plain sentences: what was found or changed, where, and what is left. Do not replay the work.`

const MessageInput = Schema.Struct({
  message: Schema.String.annotate({
    description:
      "What the parent needs to know now: a question that blocks you, a finding that changes the plan, or a problem. One short paragraph with references, not file contents.",
  }),
})

const MessageOutput = Schema.Struct({
  parentSessionID: Schema.String,
  delivered: Schema.Boolean,
})

const LIGHT_DESCRIPTION =
  "A light worker on a cheaper model for one small job given in full: a mechanical edit, a rename, one lookup, a summary of one file. Give it exact instructions and what to return."

export const MESSAGE_DESCRIPTION = [
  "Message the session that started you (your parent, usually the orchestrator) while you keep working.",
  "Use it when you need an answer only the parent or the user can give, or when you find something that changes the plan. Your final report still goes back on its own when you finish, so do not use this for routine progress.",
  "The message reaches the parent at its next step. Its reply, if any, arrives as a new message in this session. Keep working on what does not depend on the answer; if everything does, say so in your message and end your turn.",
].join("\n")

/** The text the parent sees, fenced so it reads as a report from a child and not as the user speaking. */
export function render(input: { readonly sessionID: string; readonly agent: string; readonly message: string }) {
  return [
    `<subagent-message sessionID="${input.sessionID}" agent="${input.agent}">`,
    input.message,
    "</subagent-message>",
    `To reply, call subagent with sessionID "${input.sessionID}".`,
  ].join("\n")
}

export const Plugin = define({
  id: "opencode.orchestrator",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.agent.transform((editor) => {
      editor.update(ID, (agent) => {
        agent.name = Agent.Name.make("Orchestrator")
        agent.description =
          "The default agent. Answers quick asks itself and delegates deep work to subagents with tight briefs."
        agent.mode = "primary"
        agent.model ??= MODELS.orchestrator
        // Not `system`: that would replace core's base prompt and its tool guidance. The context hook below adds
        // PROMPT after the base prompt, and `system` stays free for additions such as the research lead's method.
        agent.permissions.push(
          { action: "question", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "allow" },
          // Changes go to a subagent, so their diffs and tool output stay out of this context.
          { action: "edit", resource: "*", effect: "deny" },
          // A root session has no parent to message.
          { action: MESSAGE_PARENT, resource: "*", effect: "deny" },
        )
      })
      // Read-only search is narrow work: run it on the cheap model, and let it message the orchestrator.
      editor.update(Agent.ID.make("explore"), (agent) => {
        agent.model ??= MODELS.narrow
        agent.permissions.push({ action: MESSAGE_PARENT, resource: "*", effect: "allow" })
      })
      editor.update(Agent.ID.make("general"), (agent) => {
        agent.model ??= MODELS.orchestrator
      })
      editor.update(LIGHT, (agent) => {
        agent.name = Agent.Name.make("Light")
        agent.description = LIGHT_DESCRIPTION
        agent.mode = "subagent"
        agent.model ??= MODELS.narrow
        agent.permissions.push(
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
        )
      })
      editor.default(ID)
    })

    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        if (event.agent === ID) {
          // Core's first system part is its base prompt, or the agent's `system` when one is set (the research lead's
          // method). Make it base prompt, then PROMPT, then that addition. Stable text, so the cached prefix holds.
          const base = SessionSystemPrompt.make(Object.keys(event.tools))
          const head = `${base}\n\n${PROMPT}`
          const first = event.system[0]
          if (first !== undefined && !first.text.startsWith(head)) {
            const rest = first.text.startsWith(base) ? first.text.slice(base.length).trimStart() : first.text
            event.system[0] = { ...first, text: rest === "" ? head : `${head}\n\n${rest}` }
          }
        }
        if (event.tools[MESSAGE_PARENT] === undefined) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
        // Only a subagent's session has a parent to message.
        if (session._tag === "Some" && session.value.parentID === undefined) delete event.tools[MESSAGE_PARENT]
      }),
    )

    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: MESSAGE_PARENT,
        options: { codemode: false },
        description: MESSAGE_DESCRIPTION,
        input: MessageInput,
        output: MessageOutput,
        execute: (input, context) =>
          Effect.gen(function* () {
            const session = yield* ctx.session
              .get({ sessionID: context.sessionID })
              .pipe(Effect.mapError(() => new Tool.Error({ message: `Session not found: ${context.sessionID}` })))
            const parentID = session.parentID
            if (parentID === undefined)
              return yield* new Tool.Error({
                message: "This session has no parent. Reply to the user directly instead.",
              })
            yield* ctx.session
              .synthetic({
                sessionID: parentID,
                text: render({ sessionID: context.sessionID, agent: context.agent, message: input.message }),
                description: "Message from a subagent",
                metadata: { source: "subagent-message", childID: context.sessionID, agent: context.agent },
                // Reaches a running parent at its next step, and wakes an idle one.
                delivery: "steer",
              })
              .pipe(Effect.mapError(() => new Tool.Error({ message: `Could not reach the parent ${parentID}` })))
            return {
              output: { parentSessionID: parentID, delivered: true },
              content: "Delivered to your parent. Keep working on what does not depend on its reply.",
            }
          }),
      }),
    )
  }),
})
