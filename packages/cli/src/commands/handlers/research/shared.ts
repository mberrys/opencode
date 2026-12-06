import { EOL } from "node:os"
import path from "node:path"
import type { Graph } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import { Effect, Option } from "effect"

/**
 * Opens the record in `<directory>/.research/` for reading only. It never creates one, so a mistyped directory fails
 * instead of verifying an empty record.
 */
export const open = (directory: Option.Option<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => Store.openReadOnly(path.resolve(Option.getOrElse(directory, () => process.cwd()))),
      catch: (error) =>
        new Error(`no research record to read: ${error instanceof Error ? error.message : String(error)}`),
    }),
    (reader) => Effect.sync(() => reader.close()),
  )

/**
 * Opens an existing record for writing under its own project id. It never creates one: the project id belongs to the
 * server's project, and a record made here under another id would refuse the research plugin.
 */
export const openWriter = (directory: Option.Option<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const root = path.resolve(Option.getOrElse(directory, () => process.cwd()))
        const reader = Store.openReadOnly(root)
        const projectId = reader.projectId
        reader.close()
        return Store.open(root, { projectId })
      },
      catch: (error) =>
        new Error(
          `no research record to write to: ${error instanceof Error ? error.message : String(error)}. The project's first research call creates it`,
        ),
    }),
    (store) => Effect.sync(() => store.close()),
  )

export const print = (lines: readonly string[]) =>
  Effect.sync(() => process.stdout.write(lines.filter((line) => line !== "").join(EOL) + EOL))

/**
 * The runs started since `since`, each with whether it ended in an answer. The research plugin composes an answer only
 * once answered plus disclosed equals asked, so a run with an answer balanced its sub-questions, and one without did not.
 */
export function runsSince(graph: Graph.Graph, since: Date) {
  const tool = (name: string) =>
    graph
      .ofKind("receipt")
      .map((entry) => entry.revision)
      .filter(
        (revision) =>
          revision.kind === "receipt" &&
          revision.body.step.kind === "tool" &&
          revision.body.step.tool === name &&
          revision.body.outcome.status === "ok" &&
          revision.context !== "none",
      )
  const answered = new Set(
    tool("research.answer").map((revision) => (revision.context === "none" ? "" : revision.context.run)),
  )
  // One entry per run: a lead that rewrites its protocol leaves several protocol receipts in the same run.
  const runs = new Set(
    tool("research.protocol")
      .filter((revision) => revision.kind === "receipt" && Date.parse(revision.body.at.started) >= since.getTime())
      .map((revision) => (revision.context === "none" ? "none" : revision.context.run)),
  )
  return [...runs].map((run) => ({ run, answered: answered.has(run) }))
}

/**
 * Reports a research command's failure as one line on stderr with exit code 1, instead of the stack trace the CLI prints
 * for an unexpected failure: a missing record or a mistyped id is the user's to fix, not a crash.
 */
export const scopedReported = <A, R>(effect: Effect.Effect<A, Error, R>) =>
  Effect.scoped(effect).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(`${error.message}${EOL}`)
        // packages/research/CLI.md: 1 is "could not", 2 is "the record failed a check".
        process.exitCode = 1
      }),
    ),
  )
