import http from "node:http"
import https from "node:https"
import net from "node:net"

const GUARD_SYMBOL = Symbol.for("exhibit.offlineGuardInstalled")
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"])

function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) {
    return true
  }
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

function extractHostFromUrl(input: unknown): string | null {
  if (typeof input === "string") {
    try {
      const parsed = new URL(input)
      if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
        return "127.0.0.1"
      }
      return parsed.hostname
    } catch {
      return input
    }
  }
  if (input instanceof URL) {
    return input.hostname
  }
  if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
    return extractHostFromUrl(input.url)
  }
  return null
}

function extractHostFromHttpArgs(args: readonly unknown[]): string | null {
  const first = args[0]
  if (typeof first === "string" || first instanceof URL) {
    return extractHostFromUrl(first)
  }
  if (first && typeof first === "object") {
    const opts = first as { readonly host?: string; readonly hostname?: string }
    return opts.hostname ?? opts.host ?? null
  }
  return null
}

function extractHostFromConnectArgs(args: readonly unknown[]): {
  readonly isIpc: boolean
  readonly host: string | null
} {
  const first: unknown = Array.isArray(args[0]) ? (args[0] as readonly unknown[])[0] : args[0]
  if (typeof first === "string") {
    return { isIpc: true, host: null }
  }
  if (typeof first === "number") {
    const second = args[1]
    return { isIpc: false, host: typeof second === "string" ? second : null }
  }
  if (first && typeof first === "object") {
    const opts = first as { readonly path?: string; readonly host?: string }
    if (typeof opts.path === "string") {
      return { isIpc: true, host: null }
    }
    return { isIpc: false, host: opts.host ?? null }
  }
  return { isIpc: false, host: null }
}

function blockNetwork(api: string, host: string): never {
  throw new Error(`Offline test guard blocked ${api} network call to "${host}"`)
}

function patchHttpFamily(): void {
  const originalHttpRequest = http.request.bind(http)
  http.request = ((...args: Parameters<typeof http.request>) => {
    const host = extractHostFromHttpArgs(args)
    if (!isLoopbackHost(host)) {
      blockNetwork("http.request", host ?? "unknown")
    }
    return originalHttpRequest(...args)
  }) as typeof http.request

  const originalHttpGet = http.get.bind(http)
  http.get = ((...args: Parameters<typeof http.get>) => {
    const host = extractHostFromHttpArgs(args)
    if (!isLoopbackHost(host)) {
      blockNetwork("http.get", host ?? "unknown")
    }
    return originalHttpGet(...args)
  }) as typeof http.get

  const originalHttpsRequest = https.request.bind(https)
  https.request = ((...args: Parameters<typeof https.request>) => {
    const host = extractHostFromHttpArgs(args)
    if (!isLoopbackHost(host)) {
      blockNetwork("https.request", host ?? "unknown")
    }
    return originalHttpsRequest(...args)
  }) as typeof https.request

  const originalHttpsGet = https.get.bind(https)
  https.get = ((...args: Parameters<typeof https.get>) => {
    const host = extractHostFromHttpArgs(args)
    if (!isLoopbackHost(host)) {
      blockNetwork("https.get", host ?? "unknown")
    }
    return originalHttpsGet(...args)
  }) as typeof https.get
}

function patchSocketConnect(): void {
  const originalConnect = Reflect.get(net.Socket.prototype, "connect") as (
    this: net.Socket,
    ...a: unknown[]
  ) => net.Socket
  Reflect.set(
    net.Socket.prototype,
    "connect",
    function guardedConnect(this: net.Socket, ...args: unknown[]): net.Socket {
      const { isIpc, host } = extractHostFromConnectArgs(args)
      if (!isIpc && !isLoopbackHost(host)) {
        blockNetwork("net.Socket.connect", host ?? "unknown")
      }
      return originalConnect.apply(this, args)
    },
  )
}

export function installOfflineGuard(): void {
  const globalBag = globalThis as Record<symbol, unknown>
  if (globalBag[GUARD_SYMBOL]) {
    return
  }
  globalBag[GUARD_SYMBOL] = true

  const originalFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const host = extractHostFromUrl(input)
    if (!isLoopbackHost(host)) {
      return Promise.reject(
        new Error(`Offline test guard blocked fetch network call to "${host ?? "unknown"}"`),
      )
    }
    return originalFetch(input, init)
  }

  patchHttpFamily()
  patchSocketConnect()
}

installOfflineGuard()
