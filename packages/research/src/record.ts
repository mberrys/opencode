export * as Record from "./record.js"

import { Find } from "@opencode/research-library"
import { Layout, Store } from "@opencode/research-store"
import { existsSync } from "node:fs"

// One open record per project directory and project id in this process, shared by the research plugin and the capture
// plugin, so they commit through one handle. Each holder releases it; the last release closes it.
const open = new Map<string, { readonly store: Store.Store; holders: number }>()

export interface Handle {
  /**
   * The record, opened on first use. With `create: false` it is not created, and is undefined where none exists. After
   * `release` it is always undefined, so work that finishes late, such as a response still streaming, never reopens it.
   */
  readonly get: (options?: { readonly create?: boolean }) => Store.Store | undefined
  readonly release: () => void
}

export function handle(directory: string, projectId: string): Handle {
  const key = JSON.stringify([directory, projectId])
  let held = false
  let released = false
  return {
    get: (options) => {
      if (released) return undefined
      const current = open.get(key)
      if (current !== undefined) {
        if (!held) {
          current.holders += 1
          held = true
        }
        return current.store
      }
      if (options?.create === false && !existsSync(Layout.of(directory).database)) return undefined
      const store = Store.open(directory, { projectId })
      open.set(key, { store, holders: 1 })
      held = true
      // Decode the library's texts in the background, so the first search or grep is as fast as later ones.
      Find.warm(store).catch(() => {})
      return store
    },
    release: () => {
      released = true
      if (!held) return
      held = false
      const current = open.get(key)
      if (current === undefined) return
      current.holders -= 1
      if (current.holders > 0) return
      open.delete(key)
      current.store.close()
    },
  }
}
