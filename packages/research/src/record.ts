export * as Record from "./record.js"

import { Find } from "@opencode/research-library"
import { Layout, Store } from "@opencode/research-store"
import { existsSync } from "node:fs"

// One open record per project directory in this process, shared by the research plugin and the capture plugin, so
// they commit through one handle. Each holder releases it; the last release closes it.
const open = new Map<string, { readonly store: Store.Store; holders: number }>()

export interface Handle {
  /** The record, opened on first use. With `create: false` it is not created, and is undefined where none exists. */
  readonly get: (options?: { readonly create?: boolean }) => Store.Store | undefined
  readonly release: () => void
}

export function handle(directory: string, projectId: string): Handle {
  let held = false
  return {
    get: (options) => {
      const current = open.get(directory)
      if (current !== undefined) {
        if (!held) {
          current.holders += 1
          held = true
        }
        return current.store
      }
      if (options?.create === false && !existsSync(Layout.of(directory).database)) return undefined
      const store = Store.open(directory, { projectId })
      open.set(directory, { store, holders: 1 })
      held = true
      // Decode the library's texts in the background, so the first search or grep is as fast as later ones.
      Find.warm(store).catch(() => {})
      return store
    },
    release: () => {
      if (!held) return
      held = false
      const current = open.get(directory)
      if (current === undefined) return
      current.holders -= 1
      if (current.holders > 0) return
      open.delete(directory)
      current.store.close()
    },
  }
}
