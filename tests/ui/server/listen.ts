import http from "node:http"
import type { Socket } from "node:net"

import type { Clock } from "../../../core/domain/clock"

export type NextRequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>

export interface ReadyPayload {
  readonly ready?: boolean
  readonly url: string
  readonly port: number
  readonly controlUrl: string
  readonly token: string
  readonly tokenUrl: string
  readonly dataRoot: string
}

export type ReadyLineResult =
  | { readonly kind: "ignore" }
  | { readonly kind: "valid"; readonly payload: ReadyPayload }
  | { readonly kind: "invalid" }

export function parseListenPort(raw: string | undefined, envName: string): number {
  if (raw === undefined || raw.trim() === "") return 0
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${envName}: "${raw}"`)
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed > 65_535) {
    throw new Error(`Invalid ${envName}: "${raw}"`)
  }
  return parsed
}

export function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.closeAllConnections()
    if (!server.listening) {
      resolve()
      return
    }
    server.close((err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export async function listenLoopback(
  server: http.Server,
  port: number,
  label: string,
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening)
      reject(err)
    }
    const onListening = (): void => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
  const addr = server.address()
  if (addr === null || typeof addr === "string" || !Number.isInteger(addr.port) || addr.port <= 0) {
    await closeHttpServer(server)
    throw new Error(`${label} bound to an invalid address`)
  }
  return addr.port
}

function isValidLoopbackHttpUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || !URL.canParse(raw)) return false
  const parsed = new URL(raw)
  const port = Number(parsed.port)
  return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && Number.isInteger(port) && port > 0
}

function isValidReadyPayload(parsed: ReadyPayload): boolean {
  if (!parsed.ready || !Number.isInteger(parsed.port) || parsed.port <= 0) return false
  const expectedUrl = `http://127.0.0.1:${String(parsed.port)}`
  return (
    parsed.url === expectedUrl &&
    isValidLoopbackHttpUrl(parsed.controlUrl) &&
    typeof parsed.token === "string" &&
    parsed.token.length > 0 &&
    parsed.tokenUrl === `${expectedUrl}/auth/local?token=${parsed.token}`
  )
}

export function readReadyLine(line: string): ReadyLineResult {
  if (!line.trim().startsWith("{")) return { kind: "ignore" }
  let parsed: ReadyPayload
  try {
    parsed = JSON.parse(line) as ReadyPayload
  } catch { // slop-ok: swallowed-exception child stdout may contain non-JSON lines starting with '{'
    return { kind: "ignore" }
  }
  if (!parsed.ready) return { kind: "ignore" }
  return isValidReadyPayload(parsed) ? { kind: "valid", payload: parsed } : { kind: "invalid" }
}

export function createNextHttpServer(
  trackedStreams: Set<{ readonly path: string; readonly socket: Socket }>,
  getHandler: () => NextRequestHandler | null,
): http.Server {
  return http.createServer((req, res) => {
    const handle = getHandler()
    if (!handle) {
      res.writeHead(503, { "Content-Type": "text/plain" })
      res.end("UI test server starting")
      return
    }
    const reqUrl = req.url ?? "/"
    const isSse = reqUrl.includes("/events") || (req.headers.accept ?? "").includes("text/event-stream")
    if (isSse) {
      const entry = { path: reqUrl, socket: req.socket }
      trackedStreams.add(entry)
      res.once("close", () => { trackedStreams.delete(entry) })
      res.once("finish", () => { trackedStreams.delete(entry) })
    }
    void handle(req, res)
  })
}

export async function awaitAllStarts<T>(
  starts: readonly Promise<T>[],
): Promise<readonly T[]> {
  let hasFailure = false
  let firstFailure: unknown
  const settled = await Promise.allSettled(
    starts.map((start) =>
      start.catch((err: unknown) => {
        if (!hasFailure) {
          hasFailure = true
          firstFailure = err
        }
        throw err
      }),
    ),
  )
  if (hasFailure) {
    throw firstFailure
  }
  const values: T[] = []
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      values.push(outcome.value)
    }
  }
  return values
}

export function createClockControl(): {
  readonly clock: Clock
  readonly advanceClockMs: (ms: number) => string
  readonly resetClock: () => void
} {
  let clockOffsetMs = 0
  const clock: Clock = { now: () => new Date(Date.now() + clockOffsetMs) }
  return {
    clock,
    advanceClockMs: (ms: number) => {
      clockOffsetMs += ms
      return clock.now().toISOString()
    },
    resetClock: () => { clockOffsetMs = 0 },
  }
}
