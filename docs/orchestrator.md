# Orchestrator and model tiers

Fork-only (`packages/core/src/plugin/orchestrator.ts`).

## The orchestrator is the default agent

Every chat opens with the `orchestrator` agent instead of `build`. It works like a coordinator:

- It answers quick asks itself (a handful of tool calls).
- It delegates deep work, and every file change, to subagents: `general` for changes and multi-step work, `explore`
  for read-only searches, and specialists such as the research team. It cannot edit files; its shell use is meant for
  quick read-only checks.
- Subagents run in the background. It steers a running one by calling `subagent` again with its `sessionID`.
- A subagent can message it mid-task with the `message_parent` tool (a question that blocks it, or a finding that
  changes the plan). The message arrives as a `<subagent-message>`.
- It combines results into one short answer.

`build` and `plan` are unchanged and still selectable. To open chats with another agent, set `default_agent` in your
config. The orchestrator's edit ban is a permission rule, so `"edit": "allow"` in its agent config re-enables editing,
as for Plan.

With the `research` flag on, the orchestrator is also the lead researcher: a research question in any chat runs the
reader, critic and writer team (see [research.md](research.md)).

## Model tiers

Agents get their model by tier, from the lead down:

| Tier                | Agents                                                             | Default                                  |
| ------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| 0, lead             | `orchestrator`, `build`, `plan`, `research`, `loop`, `loop-critic` | `anthropic/claude-sonnet-5-5`            |
| 1, deep subagents   | `general`, `critic`, `writer`                                      | `anthropic/claude-haiku-5-5`             |
| 2, narrow subagents | `explore`, `reader`                                                | the tier-1 model unless a third is given |

Swap the chain with `experimental.model_tiers`, lead first. A missing tier takes the one above it, and entries that are
not `providerID/modelID` are skipped. An agent's own `model` in config still wins.

```jsonc title="opencode.jsonc"
{
  "experimental": {
    "model_tiers": ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"],
  },
}
```

## Advisor

Work never moves to a bigger model by switching. Instead, agents consult a stronger model through Anthropic's advisor
tool (beta `advisor-tool-2026-03-01`), which reads the conversation and returns advice. It is added to Anthropic
requests by an `http.request` hook, at most 3 consultations per model call, and only when the advisor ranks above the
model doing the work (Haiku 5.5 < Sonnet 5.5 < Opus 5.5 < Fable 5.2).

| Setting                             | Default                       | Effect                                                 |
| ----------------------------------- | ----------------------------- | ------------------------------------------------------ |
| `experimental.advisor_model`        | `"anthropic/claude-opus-5-5"` | The advisor, as `providerID/modelID` (Anthropic only). |
| `experimental.advisor_model: false` |                               | No advisor.                                            |

### Outside advisor (other providers)

Anthropic's advisor tool is a beta that runs only on Anthropic's own API. For every other provider there is a second
system, the outside advisor (`packages/core/src/plugin/consult.ts`, studio-berry/research-assistant#113). The model
doing the work sees an `advisor` tool there too. When it calls the tool, the harness asks the stronger model itself
through `session.generate`, and the advice comes back as the tool's result. Because it runs through `session.generate`:

- The advisor reads the session's whole context: system prompt, tools, every turn and tool result.
- Its usage counts toward the session's totals, priced at the advisor's rates.
- Its HTTP call passes the session's hooks, so a research run keeps it on the record.

The two systems run side by side and never on the same step: Anthropic steps get the native tool, and other providers
get the outside one. They are to merge once the native tool leaves beta or reaches more platforms, because its built-in
advisor caching makes repeat consults much cheaper (studio-berry/research-assistant#146).

| Setting                             | Default | Effect                                                                                                     |
| ----------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `experimental.consult_model`        | off     | The outside advisor, as `providerID/modelID`, or a list with one entry per provider. Anthropic is ignored. |
| `experimental.consult_model: false` |         | Off: no tool and no hooks.                                                                                 |

Rules:

- **Same provider only.** `session.generate` can swap the model only within the session's provider. So a Mistral step
  consults the Mistral entry, and a Bedrock step consults the Bedrock entry. A provider with no entry gets no tool.
  Consulting a model on another provider is not built yet.
- **Rank.** The advisor must outrank the model doing the work. Claude models are ranked by name, including ids that
  wrap one, such as Bedrock's. Any other configured model counts as stronger as long as it is a different model.
- **Limits.** At most 3 consults per model step and 8 per session. After that the tool stays defined, so the cached
  prefix holds, and answers that the advisor is unavailable.
- **Output.** The advisor's output is capped at 2048 tokens per consult. Its prompt also asks it to keep to about
  100 words. Advice that hits the cap ends with a note saying it was cut.
- **Failures.** A failure never fails the step. A cap reached, a timeout (90 s), a transcript too long for the
  advisor, a missing model or a provider error each come back as "Advisor unavailable (code). Continue without advice."

Not built yet: nudges for small models that under-call it, a per-run budget tied to the loop budget profiles, and
cross-provider consults.

```jsonc
{
  "experimental": {
    "consult_model": ["mistral/mistral-large-4", "amazon-bedrock/us.anthropic.claude-opus-5-5"],
  },
}
```

## Compaction for research agents

With the `research` flag on, sessions of the `research`, `reader`, `critic` and `writer` agents compact when their
context reaches about 400k tokens, instead of near the top of the window. Other agents keep the default from
`compaction.buffer`. On a window of 600k tokens or less, the research setting is ignored and the default applies.

This uses a per-agent buffer that core's compaction now supports (`agents.<id>.buffer` in `SessionCompaction`
settings). It is set by the research plugin, not from a config file.
