import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Layout, Store, StoreError } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Receipt } from "../src/receipt.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function record(busyTimeoutMs?: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-receipt-"))
  made.push(directory)
  const store = Store.open(directory, {
    projectId: "project-1",
    ...(busyTimeoutMs === undefined ? {} : { busyTimeoutMs }),
  })
  opened.push(store)
  return { directory, store }
}

const actor: Receipt.Actor = {
  program: "research@2.3.0",
  key: "call-1#0",
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
}

const tool: Receipt.Tool = {
  tool: "library.grep",
  version: "1",
  replay: "stored",
  input: { pattern: "union" },
  output: { matches: [] },
  schema: { input: "library.grep-input@1", output: "library.grep-output@1" },
}

// A call started before it ended: the receipt says so.
const STARTED = "2026-01-01T00:00:00Z"

const busy = () => new StoreError("writer-busy", "another writer held the record past the busy timeout")

/** A store whose commits are refused the first `refusals` times with `error`, and pass to `store` after that. */
function refusing(store: Store.Store, refusals: number, error: () => Error = busy) {
  const requests: Store.CommitRequest[] = []
  return {
    requests,
    store: {
      ...store,
      commit: (request: Store.CommitRequest) => {
        requests.push(request)
        if (requests.length <= refusals) throw error()
        return store.commit(request)
      },
    } satisfies Store.Store,
  }
}

describe("a commit refused because another writer held the lock", () => {
  test("is made again, with the same request, and reports how many times it was made", () => {
    const { store } = record()
    const flaky = refusing(store, 2)
    const written = Receipt.commit(flaky.store, actor, STARTED, tool, [])
    expect(written.attempts).toBe(3)
    expect(written.seq).toBe(1)
    expect(written.replayed).toBe(false)
    expect(flaky.requests).toHaveLength(3)
    // The request is sent again as it was: a rebuilt receipt would have a new id.
    expect(flaky.requests[1]).toBe(flaky.requests[0])
    expect(flaky.requests[2]).toBe(flaky.requests[0])
    expect(store.head()?.seq).toBe(1)
    expect(store.verify().ok).toBe(true)
  })

  test("fails the call after three refusals, with the store's own refusal", () => {
    const { store } = record()
    const flaky = refusing(store, 3)
    expect(() => Receipt.commit(flaky.store, actor, STARTED, tool, [])).toThrow(
      expect.objectContaining({ code: "writer-busy" }),
    )
    expect(flaky.requests).toHaveLength(Receipt.COMMIT_ATTEMPTS)
    expect(store.head()).toBeUndefined()
  })

  test("is the only refusal made again", () => {
    const { store } = record()
    const flaky = refusing(store, 1, () => new StoreError("idempotency-conflict", "the key already committed"))
    expect(() => Receipt.commit(flaky.store, actor, STARTED, tool, [])).toThrow(
      expect.objectContaining({ code: "idempotency-conflict" }),
    )
    expect(flaky.requests).toHaveLength(1)
    const failing = refusing(store, 1, () => new Error("disk full"))
    expect(() => Receipt.commit(failing.store, actor, STARTED, tool, [])).toThrow("disk full")
    expect(failing.requests).toHaveLength(1)
  })

  test("lands once the other writer lets go, with the bytes the handle admitted", async () => {
    // Another thread holds the write lock past one busy timeout, as a writer that stalled mid-commit does.
    const { directory, store } = record(150)
    const holder = new Worker(
      URL.createObjectURL(
        new Blob(
          [
            `import { Database } from "bun:sqlite"
            self.onmessage = ({ data }) => {
              const db = new Database(data.file)
              db.run("BEGIN IMMEDIATE")
              postMessage("held")
              Bun.sleepSync(data.holdMs)
              db.run("ROLLBACK")
              db.close()
              postMessage("released")
            }`,
          ],
          { type: "application/javascript" },
        ),
      ),
    )
    const released = new Promise((resolve) =>
      holder.addEventListener("message", (event) => event.data === "released" && resolve(undefined)),
    )
    await new Promise((resolve) => {
      holder.addEventListener("message", (event) => event.data === "held" && resolve(undefined), { once: true })
      holder.postMessage({ file: Layout.of(directory).database, holdMs: 250 })
    })
    const written = Receipt.commit(store, actor, STARTED, tool, [])
    await released
    holder.terminate()
    expect(written.attempts).toBeGreaterThan(1)
    expect(written.seq).toBe(1)
    // The receipt names its input and output, which were held by the handle and are written by the commit.
    expect(store.verify().ok).toBe(true)
  })
})
