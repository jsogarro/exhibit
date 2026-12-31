import { openSseStream, SseHttpError, type SseEvent } from "../api/sse"

export const TERMINAL_JOB_EVENTS = new Set([
  "job.succeeded",
  "job.failed",
  "job.dead",
  "job.canceled",
])

export const TERMINAL_JOB_STATES = new Set(["succeeded", "failed", "dead", "canceled"])

export interface ResilientJobStreamOptions {
  readonly jobId: string
  readonly initialLastEventId?: string
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly retryDelayMs?: number
  readonly maxReconnects?: number
  readonly checkJobState?: (jobId: string, signal?: AbortSignal) => Promise<string | null>
  readonly onEvent: (event: SseEvent) => void
  readonly onFallbackToPoll?: (retryAfterMs?: number) => void
}

export interface ResilientJobStreamResult {
  readonly reason: "terminal" | "aborted" | "rate_limited" | "max_reconnects"
  readonly lastEventId?: string
}

interface StreamCursor {
  lastEventId: string | undefined
  retryMs: number
}

function pauseForReconnect(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function isJobTerminal(options: ResilientJobStreamOptions, jobUrl: string): Promise<boolean> {
  if (options.checkJobState) {
    const state = await options.checkJobState(options.jobId, options.signal)
    return Boolean(state && TERMINAL_JOB_STATES.has(state))
  }
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const res = await fetchImpl(jobUrl, { credentials: "same-origin", signal: options.signal }).catch(() => null)
  if (!res?.ok) return false
  const data = (await res.json().catch(() => null)) as { readonly state?: string } | null
  return Boolean(data?.state && TERMINAL_JOB_STATES.has(data.state))
}

function classifyStreamError(
  err: unknown,
  options: ResilientJobStreamOptions,
): "aborted" | "rate_limited" | "terminal" | "retry" {
  if (options.signal?.aborted) return "aborted"
  if (!(err instanceof SseHttpError)) return "retry"
  if (err.status === 429) {
    options.onFallbackToPoll?.(err.retryAfterMs)
    return "rate_limited"
  }
  if (err.status === 404 || err.status === 401 || err.status === 403) return "terminal"
  return "retry"
}

async function runSingleAttempt(params: {
  readonly options: ResilientJobStreamOptions
  readonly streamUrl: string
  readonly jobUrl: string
  readonly cursor: StreamCursor
}): Promise<"terminal" | "aborted" | "rate_limited" | "retry"> {
  const { options, streamUrl, jobUrl, cursor } = params
  const status = { sawTerminal: false }

  try {
    const res = await openSseStream(streamUrl, {
      lastEventId: cursor.lastEventId,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      onRetry: (ms) => {
        cursor.retryMs = Math.max(50, Math.min(ms, 10_000))
      },
      onEvent: (ev) => {
        if (ev.id !== undefined) cursor.lastEventId = ev.id
        if (TERMINAL_JOB_EVENTS.has(ev.event)) status.sawTerminal = true
        options.onEvent(ev)
      },
    })
    if (res.lastEventId !== undefined) cursor.lastEventId = res.lastEventId
    if (status.sawTerminal) return "terminal"
    if (!res.sawShutdown && (await isJobTerminal(options, jobUrl))) return "terminal"
    return "retry"
  } catch (err) {
    return classifyStreamError(err, options)
  }
}

export async function openResilientJobStream(
  options: ResilientJobStreamOptions,
): Promise<ResilientJobStreamResult> {
  const cursor: StreamCursor = {
    lastEventId: options.initialLastEventId,
    retryMs: options.retryDelayMs ?? 300,
  }
  const maxReconnects = options.maxReconnects ?? 50
  const streamUrl = `/v1/jobs/${encodeURIComponent(options.jobId)}/events`
  const jobUrl = `/v1/jobs/${encodeURIComponent(options.jobId)}`

  for (let attempt = 0; attempt <= maxReconnects; attempt += 1) {
    if (options.signal?.aborted) return { reason: "aborted", lastEventId: cursor.lastEventId }
    const outcome = await runSingleAttempt({ options, streamUrl, jobUrl, cursor })
    if (outcome !== "retry") return { reason: outcome, lastEventId: cursor.lastEventId }
    if (attempt >= maxReconnects) break
    const ok = await pauseForReconnect(cursor.retryMs, options.signal)
    if (!ok) return { reason: "aborted", lastEventId: cursor.lastEventId }
  }

  return { reason: "max_reconnects", lastEventId: cursor.lastEventId }
}
