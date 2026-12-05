# `opencode research`

The research record's command line. Every command but `run` works on the record in `<directory>/.research/`
(`--directory`, default the current directory) and never creates one: a directory with no record fails with
`no research record`. `verify`, `export`, `replay` and `show` open the record read-only.

## Exit codes

| Code | Meaning                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The command did what it was asked.                                                                                                          |
| `1`  | It could not: no record in the directory, an unknown id, a refused or failed call, or no research agent on the server. Nothing was written. |
| `2`  | It ran, and the record failed a check: `verify` or `export` found problems, or `replay` could not confirm every step.                       |

| Command                           | `0`                                                                     | `1`                                                                                                     | `2`                                                                           |
| --------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `verify`                          | The record verifies.                                                    | No record.                                                                                              | Problems, listed one per line before the count.                               |
| `export <out>`                    | Bundle written and it verifies.                                         | No record, or `<out>` is not new or empty.                                                              | Bundle written, but it carries problems that `node verify.mjs` reports too.   |
| `replay [--run]`                  | Every step confirmed, Code Mode scripts run again from their call logs. | No record.                                                                                              | A mismatch, an unverifiable step, or nothing to replay.                       |
| `show <id>`                       | The newest revision, as JSON.                                           | No record, or no object has the id.                                                                     | —                                                                             |
| `add <target>`                    | Added, or declined at the prompt (`nothing was recorded`).              | No record, or the file or URL could not be added.                                                       | —                                                                             |
| `adopt <claim>`, `reject <claim>` | Ruled, or declined at the prompt (`nothing was recorded`).              | No record, not a claim, or not at a terminal: a ruling counts only when confirmed there.                | —                                                                             |
| `run <question>`                  | The run finished, gaps and "no support" included.                       | The server has no research agent (the `research` flag is off), the run failed, or it wrote no protocol. | The run ended without an answer: answered plus disclosed did not equal asked. |

A run that ends with open sub-questions recorded as gaps, or that finds the sources do not support the question, has
finished: it exits 0. The answer discloses each gap. 1 means the run could not finish (board #31 item 1, decided
2026-12-04). 2 means a run it started (a protocol written since the command began) has no answer: `research_answer`
composes one only once every sub-question is answered by an evidenced claim or disclosed as a gap or as unfinished, so a
run without one did not account for what it was asked (#23).

`run` uses the running server, or starts one for itself when none is running. The server needs the `research` flag
(`OPENCODE_FLAGS=research` or `experimental.research`; on by default in local and dev builds). With
the flag off it prints `the server has no research agent; turn the research flag on with OPENCODE_FLAGS=research or
experimental.research` and exits `1` without starting a session.

`packages/cli/test/research.test.ts` runs each code above.
