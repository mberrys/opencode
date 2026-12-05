export type * from "@opencode/research"

// The research harness needs Bun and the filesystem, and its plugins skip themselves before loading it.
throw new Error("The research harness is unavailable on the workerd runtime")
