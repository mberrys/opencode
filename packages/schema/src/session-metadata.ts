import { Schema } from "effect"

/**
 * Host-supplied session annotations, durable and opaque to core, except for `UNATTENDED`. Keys are arbitrary; values
 * must be JSON-serializable. Children and forks inherit the parent's current metadata unless the creator supplies its
 * own.
 */
export const SessionMetadata = Schema.Record(Schema.String, Schema.Json).annotate({
  identifier: "Session.Metadata",
})
export type SessionMetadata = typeof SessionMetadata.Type

/**
 * The one key core reads: `true` marks a session nobody is present to answer, such as `opencode research run`'s. A
 * permission request that would ask is denied instead, as under `Permission.Unattended`. Its subagents inherit it.
 */
export const UNATTENDED = "unattended"

export const unattended = (metadata: SessionMetadata | undefined) => metadata?.[UNATTENDED] === true
