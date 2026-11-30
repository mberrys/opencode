import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Compute } from "../src/compute.js"
import { Receipt } from "../src/receipt.js"
import { Skill } from "../src/skill.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function record() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-skill-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return { directory, store }
}

const SEARCH: Skill.Source = {
  name: "search-strategy",
  files: { "SKILL.md": "# Search strategy\n\nUse three families." },
}
const QUOTE: Skill.Source = { name: "read-and-quote", files: { "SKILL.md": "# Read and quote\n\nQuote the finding." } }

let calls = 0
const actor = (skills?: readonly Skill.Source[]): Receipt.Actor => ({
  program: "research@2.3.0",
  key: `call-${(calls += 1)}#0`,
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: `call-${calls}`,
    initiator: { voice: "agent", id: "reader" },
  },
  ...(skills === undefined ? {} : { skills }),
})

const tool: Receipt.Tool = {
  tool: "library.grep",
  version: "1",
  replay: "stored",
  input: { pattern: "union" },
  output: { matches: [] },
  schema: { input: "library.grep-input@1", output: "library.grep-output@1" },
}

const STARTED = "2026-01-01T00:00:00Z"

const receiptOf = (store: Store.Store, ref: ReturnType<typeof Receipt.commit>["receipt"]) =>
  store.graph().get(ref, "receipt")

const skillArtifacts = (store: Store.Store, transformation: string) =>
  store
    .graph()
    .entries.map((entry) => entry.revision)
    .filter(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === transformation,
    )

describe("a skill pin", () => {
  test("digests the skill's file map, which is the canonical JSON of path to blob digest", () => {
    const prepared = Skill.prepare(SEARCH)
    const file = Canonical.blobDigest(new TextEncoder().encode(SEARCH.files["SKILL.md"]))
    expect(prepared.pin).toEqual({ name: "search-strategy", digest: Canonical.digest({ "SKILL.md": file }) })
    // The map's bytes are a blob whose digest is the pin's, so the record can hold what a pin names.
    expect(Canonical.blobDigest(prepared.map)).toBe(prepared.pin.digest)
  })

  test.each(
    (
      JSON.parse(
        fs.readFileSync(path.join(import.meta.dir, "../../research-record/test/vectors/revisions.json"), "utf8"),
      ) as { skills: { name: string; files: Record<string, string>; digest: string }[] }
    ).skills,
  )("matches the contract's frozen vector: $name", (vector) => {
    expect(Skill.prepare({ name: "vector", files: vector.files }).pin.digest).toBe(vector.digest as Canonical.Digest)
  })

  test("changes with any byte of the skill's text", () => {
    const edited = { ...SEARCH, files: { "SKILL.md": SEARCH.files["SKILL.md"] + " " } }
    expect(Skill.prepare(edited).pin.digest).not.toBe(Skill.prepare(SEARCH).pin.digest)
  })
})

describe("a receipt for an agent given skills", () => {
  test("pins each skill, sorted, and the first commit stores the files the pins name", () => {
    const { store } = record()
    const written = Receipt.commit(store, actor([SEARCH, QUOTE]), STARTED, tool, [])
    const receipt = receiptOf(store, written.receipt)
    const pins = [Skill.prepare(QUOTE).pin, Skill.prepare(SEARCH).pin]
    expect(receipt.body.skills).toEqual(Skill.sorted(pins))
    expect(receipt.body.skills.map((pin) => pin.name)).toEqual(["read-and-quote", "search-strategy"])

    // One artifact per file and one per skill, written in the receipt's own commit and named by it.
    const maps = skillArtifacts(store, Skill.SKILL)
    const files = skillArtifacts(store, Skill.FILE)
    expect(maps).toHaveLength(2)
    expect(files).toHaveLength(2)
    expect(receipt.body.written).toHaveLength(4)

    // From the record alone: the map's bytes recompute the pin, and each file it lists is a stored input.
    for (const pin of receipt.body.skills) {
      const map = maps.find((artifact) => artifact.body.output.digest === pin.digest)!
      expect(map.body.output.schema).toBe(Skill.FILES)
      const listed = JSON.parse(new TextDecoder().decode(store.readBlob(map.body.output.digest as Canonical.Digest)))
      expect(Canonical.digest(listed)).toBe(pin.digest as Canonical.Digest)
      const inputs = map.body.inputs.map((ref) => store.graph().get(ref, "artifact"))
      expect(inputs.map((input) => input.body.output.digest)).toEqual(Object.values(listed))
      const text = new TextDecoder().decode(store.readBlob(listed["SKILL.md"]))
      expect(text).toBe([SEARCH, QUOTE].find((skill) => skill.name === pin.name)!.files["SKILL.md"])
      expect(inputs[0].body.output.mediaType).toBe("text/markdown")
    }
    expect(store.verify().ok).toBe(true)
  })

  test("stores a skill once, and stores it again when its text changes", () => {
    const { directory, store } = record()
    Receipt.commit(store, actor([SEARCH]), STARTED, tool, [])
    const again = Receipt.commit(store, actor([SEARCH, SEARCH]), STARTED, tool, [])
    expect(receiptOf(store, again.receipt).body.skills).toEqual([Skill.prepare(SEARCH).pin])
    expect(receiptOf(store, again.receipt).body.written).toEqual([])
    expect(skillArtifacts(store, Skill.SKILL)).toHaveLength(1)

    // A handle opened later finds the stored skill from the record, not from the first handle's memory.
    const other = Store.open(directory, { projectId: "project-1" })
    opened.push(other)
    Receipt.commit(other, actor([SEARCH]), STARTED, tool, [])
    expect(skillArtifacts(other, Skill.SKILL)).toHaveLength(1)

    const edited = { ...SEARCH, files: { "SKILL.md": "# Search strategy\n\nUse four families." } }
    const changed = Receipt.commit(other, actor([edited]), STARTED, tool, [])
    expect(receiptOf(other, changed.receipt).body.skills).toEqual([Skill.prepare(edited).pin])
    expect(skillArtifacts(other, Skill.SKILL)).toHaveLength(2)
    expect(other.verify().ok).toBe(true)
  })

  test("pins nothing for a researcher's command or an actor given no skills", () => {
    const { store } = record()
    const command = Receipt.command(store, actor(), STARTED, { command: "rule", input: {} }, [])
    expect(store.graph().get(command.receipt, "receipt").body.skills).toEqual([])
    const plain = Receipt.commit(store, actor([]), STARTED, tool, [])
    expect(receiptOf(store, plain.receipt).body.skills).toEqual([])
    expect(skillArtifacts(store, Skill.SKILL)).toHaveLength(0)
  })

  test("pins the skills on a computation's receipt too", () => {
    const { store } = record()
    const computed = Compute.record(store, actor([QUOTE]), { expression: "a - b", inputs: { a: 35, b: 11 }, from: [] })
    const receipt = store.graph().get(computed.receipt, "receipt")
    expect(receipt.body.skills).toEqual([Skill.prepare(QUOTE).pin])
    expect(receipt.body.written).toContainEqual(computed.artifact)
    expect(receipt.body.written).toHaveLength(3)
    expect(store.verify().ok).toBe(true)
  })
})
