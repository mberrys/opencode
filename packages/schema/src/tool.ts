export * as Tool from "./tool.js"

import { Effect, JsonSchema, Schema } from "effect"
import type { StandardSchemaV1 } from "@standard-schema/spec"
import type { Agent } from "./agent.js"
import type { Session } from "./session.js"
import type { SessionMessage } from "./session-message.js"

export type Metadata = Readonly<Record<string, any>>

/** Optional wire encoding of a tool's single required string field. Execution still receives the object. */
export const Freeform = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text") }),
  Schema.Struct({ type: Schema.Literal("regex"), pattern: Schema.String }),
  Schema.Struct({ type: Schema.Literal("lark"), grammar: Schema.String }),
]).annotate({ identifier: "Tool.Freeform" })
export type Freeform = typeof Freeform.Type

export const FreeformFormat = Schema.Literals(Freeform.members.map((member) => member.fields.type.literal)).annotate({
  identifier: "Tool.FreeformFormat",
})

export const CallID = Schema.String.pipe(Schema.brand("Tool.CallID"))
export type CallID = typeof CallID.Type

export interface Context {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly messageID: SessionMessage.ID
  readonly id: CallID
  readonly progress: (update: Metadata) => Effect.Effect<void>
  /**
   * Completes when the user asks the call to stop. A tool that awaits it can stop its work and fail with what it
   * has; a tool that does not is interrupted.
   */
  readonly cancel?: Effect.Effect<void>
  /** True when the tool is invoked from inside Code Mode (`execute`). */
  readonly codemode?: boolean
}

/**
 * One call a Code Mode program made, numbered in the order it started. A tool call carries the input the tool was given
 * and what the program got back: its output, the error message it saw, or that it was cut off when the program ended. A
 * call that ended is also numbered in the order calls ended (`settled`), since concurrent calls may end in another order.
 * An extension call (`fetch`, `Bun`, `path`) carries only its name: its result is not logged.
 */
export type ScriptCall =
  | {
      readonly index: number
      readonly kind: "tool"
      readonly tool: string
      readonly input: unknown
      readonly result:
        | { readonly status: "success"; readonly output: unknown; readonly settled: number }
        | { readonly status: "failure"; readonly error: string; readonly settled: number }
        | { readonly status: "interrupted" }
    }
  | { readonly index: number; readonly kind: "extension"; readonly extension: string }

/**
 * A Code Mode program's run, as the program saw it: its code, when it started, every call it made and its result. It is
 * given to `execute.after` hooks for the `execute` call, so a plugin can keep a receipt of it; it is never stored with the
 * call or shown to the model.
 */
export interface Script {
  readonly code: string
  readonly started: string
  readonly calls: ReadonlyArray<ScriptCall>
  readonly result: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string }
}

export interface Namespace {
  readonly name: string
  readonly description: string
}

export interface Options<
  CMInput extends ValueSchema<any> = ValueSchema<any>,
  CMOutput extends ValueSchema<any> | undefined = ValueSchema<any> | undefined,
> {
  readonly namespace?: string
  readonly permission?: string
  readonly codemode?:
    | boolean
    | {
        readonly pinned?: boolean
        readonly description?: string
        readonly input?: CMInput
        readonly output?: CMOutput
      }
  /** @deprecated Use `codemode.pinned` instead. Removed in the next minor. */
  readonly pinned?: boolean
}

export type ValueSchema<A = unknown> = Schema.Codec<A, any> | StandardSchemaV1<any, A> | JsonSchema.JsonSchema

type InputValue<S> = 0 extends 1 & S
  ? any
  : S extends Schema.Codec<infer A, any>
    ? A
    : S extends StandardSchemaV1<any, infer A>
      ? A
      : unknown
type OutputValue<S> = 0 extends 1 & S
  ? any
  : S extends undefined
    ? never
    : S extends Schema.Codec<infer A, any>
      ? A
      : S extends StandardSchemaV1<infer A, any>
        ? A
        : any

export class Error extends Schema.TaggedError<Error>()("Tool.Error", {
  message: Schema.String,
  error: Schema.optional(Schema.Defect()),
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
}) {}

export interface TextContent extends Schema.Schema.Type<typeof TextContent> {}
export const TextContent = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
}).annotate({ identifier: "Tool.TextContent" })

export interface FileContent extends Schema.Schema.Type<typeof FileContent> {}
export const FileContent = Schema.Struct({
  type: Schema.Literal("file"),
  uri: Schema.String,
  mime: Schema.String,
  name: Schema.optional(Schema.String),
}).annotate({ identifier: "Tool.FileContent" })

export const Content = Schema.Union([TextContent, FileContent])
  .pipe(Schema.toTaggedUnion("type"))
  .annotate({ identifier: "Tool.Content" })
export type Content = Schema.Schema.Type<typeof Content>

export interface Result<Output extends ValueSchema<any> | undefined = ValueSchema<any> | undefined> {
  readonly output?: OutputValue<Output>
  readonly content?: string | ReadonlyArray<Content>
  readonly metadata?: Metadata
}

export type Info<
  Input extends ValueSchema<any> = ValueSchema<any>,
  Output extends ValueSchema<any> | undefined = ValueSchema<any> | undefined,
  CMInput extends ValueSchema<any> = Input,
  CMOutput extends ValueSchema<any> | undefined = Output,
> = {
  readonly name: string
  readonly input: Input
  readonly freeform?: Freeform
  readonly description: string
  readonly execute: (
    input: InputValue<Input> | InputValue<CMInput>,
    context: Context,
  ) => Effect.Effect<Result<Output | CMOutput>, Error>
  readonly output?: Output
  readonly options?: Options<CMInput, CMOutput>
}
