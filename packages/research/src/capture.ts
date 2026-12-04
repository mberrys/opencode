import { Plugin } from "@opencode/plugin/effect"
import { Receipt } from "@opencode/research-library"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Record } from "./record.js"
import { PROGRAM, resolveRun } from "./tools.js"

/**
 * Model-call capture: every HTTP model call a research run makes is kept on the record as a `model` receipt, with the
 * exact request body and the response body as received. It is an audit trail of what the model was sent and said, and
 * the count the run's model-call budget is checked against. No tier or claim depends on it: the shown set is the
 * session's own cuts.
 *
 * It is a plugin of its own because hooks run in registration order, and only a hook registered after every plugin that
 * rewrites requests sees the body that was sent (check C1). Core registers it last, behind the `research` flag. Calls
 * from sessions outside a research run, and in projects without a record, are not kept and not read.
 */
export const Capture = Plugin.define({
  id: "opencode.research.capture",
  effect: Effect.fn("ResearchCapturePlugin")(function* (ctx) {
    const record = Record.handle(ctx.location.directory, ctx.location.project.id)
    yield* Effect.addFinalizer(() => Effect.sync(record.release))

    // Requests being kept, by the request object the response event hands back. This hook runs last, so no later hook
    // replaces the object between the two events.
    const pending = new WeakMap<
      Request,
      { readonly run: string; readonly started: string; readonly body: Uint8Array }
    >()
    // Numbers the calls of each session in this process, so each one commits under its own key.
    const count = new Map<string, number>()

    const runOf = (sessionID: Session.ID) => {
      const store = record.get({ create: false })
      if (store === undefined) return Effect.succeed("none")
      return resolveRun(
        () => store,
        sessionID,
        (id) =>
          ctx.session.get({ sessionID: id }).pipe(
            Effect.map((session) => session.parentID),
            Effect.orElseSucceed(() => undefined),
          ),
      )
    }

    const commit = (
      event: {
        readonly sessionID: Session.ID
        readonly agent: string
        readonly model: { readonly id: string; readonly providerID: string }
      },
      kept: { readonly run: string; readonly started: string; readonly body: Uint8Array },
      response: { readonly body?: Uint8Array; readonly error?: string },
    ) => {
      const store = record.get({ create: false })
      if (store === undefined) return
      const n = (count.get(event.sessionID) ?? 0) + 1
      count.set(event.sessionID, n)
      Receipt.model(
        store,
        {
          program: PROGRAM,
          key: `model:${event.sessionID}#${n}:${kept.started}`,
          context: {
            run: kept.run,
            session: event.sessionID,
            message: "none",
            call: "none",
            initiator: { voice: "agent", id: event.agent },
          },
        },
        kept.started,
        {
          provider: String(event.model.providerID),
          model: String(event.model.id),
          request: kept.body,
          ...(response.body === undefined ? {} : { response: response.body }),
          ...(response.error === undefined ? {} : { error: response.error }),
        },
      )
    }

    yield* ctx.session.hook("http.request", (event) =>
      Effect.gen(function* () {
        const run = yield* runOf(event.sessionID)
        if (run === "none") return
        const started = new Date().toISOString()
        // A copy of the body; the hook keeps the request object, so the original is sent as is.
        const body = new Uint8Array(yield* Effect.promise(() => event.request.clone().arrayBuffer()))
        pending.set(event.request, { run, started, body })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("research capture could not read a request", { cause }))),
    )

    yield* ctx.session.hook("http.response", (event) =>
      Effect.sync(() => {
        const kept = pending.get(event.request)
        if (kept === undefined) return
        pending.delete(event.request)
        const error = event.response.ok ? undefined : `http-${event.response.status}`
        const save = (response: { readonly body?: Uint8Array; readonly error?: string }) => {
          try {
            commit(event, kept, response)
          } catch (cause) {
            // The model call goes on; a record that refuses the receipt shows up as a missing call, not a failed run.
            console.warn("research capture could not commit a model call", cause)
          }
        }
        if (event.response.body === null) return save({ body: new Uint8Array(), ...(error ? { error } : {}) })
        // Read a copy as it streams, without holding up the model call.
        const [forward, copy] = event.response.body.tee()
        event.response = new Response(forward, {
          status: event.response.status,
          statusText: event.response.statusText,
          headers: event.response.headers,
        })
        void new Response(copy).arrayBuffer().then(
          (buffer) => save({ body: new Uint8Array(buffer), ...(error ? { error } : {}) }),
          (cause) => save({ error: `stream-${cause instanceof Error ? cause.name : "error"}` }),
        )
      }),
    )
  }),
})
