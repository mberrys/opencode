export * as Pinned from "./pinned.js"

import { AsyncLocalStorage } from "node:async_hooks"
import dns from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import { isIP, type LookupFunction } from "node:net"
import { Readable } from "node:stream"

/**
 * Fetches that connect only to the address they checked. Inside `run`, every `Fetch.get` resolves the host itself,
 * refuses it when any address it resolves to is one `refuse` names (this machine, a private network), and then connects
 * to an address it checked (the first that answers), never resolving again. So a name that answers with a public address for the check
 * and a private one for the connection (DNS rebinding) never reaches the private one.
 *
 * The connection is made with node:http(s), which ignores proxy settings. Where a proxy is set (`HTTPS_PROXY`,
 * `HTTP_PROXY`, `ALL_PROXY`), the proxy resolves names, so `run` leaves fetches to the ordinary `fetch` and the
 * caller's own check before the request is all there is.
 */

export interface Guard {
  /** True for an address that must not be reached. */
  readonly refuse: (address: string) => boolean
}

export class PinnedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PinnedError"
  }
}

/** How fetches resolve and connect: replaced in tests, which have no network. */
export const network = {
  lookup: async (hostname: string): Promise<readonly string[]> =>
    (await dns.lookup(hostname, { all: true, verbatim: true })).map((item) => item.address),
  /** Sends `init` to `url`'s host at `address`, with `url`'s own host name in the Host header and for TLS. */
  connect: (url: URL, init: RequestInit | undefined, address: string): Promise<Response> =>
    new Promise((resolve, reject) => {
      const family = isIP(address) === 6 ? 6 : 4
      const request = (url.protocol === "https:" ? https : http).request(
        url,
        {
          method: init?.method ?? "GET",
          // Bodies are read as sent, so ask for them uncompressed unless the caller asked otherwise.
          headers: { "accept-encoding": "identity", ...Object.fromEntries(new Headers(init?.headers).entries()) },
          signal: init?.signal ?? undefined,
          // The one address that was checked, whatever the name resolves to now.
          lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
            options?.all
              ? callback(null, [{ address, family }])
              : callback(null, address, family)) as unknown as LookupFunction,
        },
        (response) => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(response.headers))
            if (value !== undefined) for (const each of [value].flat()) headers.append(name, each)
          const status = response.statusCode ?? 502
          if (status < 200 || status > 599) {
            response.destroy()
            return reject(new PinnedError(`${url.host} answered with status ${status}`))
          }
          const body = status === 204 || status === 304 ? null : (Readable.toWeb(response) as unknown as ReadableStream)
          resolve(new Response(body, { status, statusText: response.statusMessage, headers }))
        },
      )
      request.on("error", reject)
      request.end()
    }),
}

const guarded = new AsyncLocalStorage<Guard>()

const proxied = () =>
  ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"].some(
    (name) => (process.env[name] ?? "") !== "",
  )

/** Runs `work` with its fetches pinned to the addresses they checked. */
export function run<T>(guard: Guard, work: () => Promise<T>): Promise<T> {
  return proxied() ? work() : guarded.run(guard, work)
}

/** The fetch `Fetch.get` uses inside `run`; undefined outside it. */
export function current(): typeof fetch | undefined {
  const guard = guarded.getStore()
  if (guard === undefined) return undefined
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const hostname = url.hostname.replace(/^\[|\]$/g, "")
    const addresses = isIP(hostname) !== 0 ? [hostname] : await resolve(hostname, init?.signal ?? undefined)
    if (addresses.length === 0) throw new PinnedError(`${url.host} does not resolve`)
    const refused = addresses.find(guard.refuse)
    if (refused !== undefined) throw new PinnedError(`${url.host} resolves to ${refused}, which this run may not reach`)
    // Each checked address in turn, as a browser would when one family is unreachable; never one that was not checked.
    let last: unknown
    for (const address of addresses) {
      try {
        return await network.connect(url, init, address)
      } catch (error) {
        if (init?.signal?.aborted || error instanceof PinnedError) throw error
        last = error
      }
    }
    throw last
  }) as typeof fetch
}

/** How long a name may take to resolve. */
export const LOOKUP_MS = 10_000

/** `network.lookup`, given up after `LOOKUP_MS` or when `signal` aborts. */
function resolve(hostname: string, signal: AbortSignal | undefined) {
  return new Promise<readonly string[]>((done, fail) => {
    const stop = (error: unknown) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", aborted)
      fail(error)
    }
    const aborted = () => stop(signal?.reason ?? new Error("aborted"))
    const timer = setTimeout(() => stop(new PinnedError(`${hostname} did not resolve in time`)), LOOKUP_MS)
    if (signal?.aborted) return aborted()
    signal?.addEventListener("abort", aborted, { once: true })
    network.lookup(hostname).then((addresses) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", aborted)
      done(addresses)
    }, stop)
  })
}
