import { openSseStream, SseHttpError } from "../api/sse"
import { describeProgressStage } from "./format"

const TERMINAL_ASK_EVENTS = new Set([
  "ask.completed",
  "ask.abstained",
  "ask.failed",
  "job.succeeded",
  "job.failed",
  "job.dead",
  "job.canceled",
])

const FALLBACK_STATUSES = new Set([401, 403, 404, 429])

export interface ObserveAskTurnOptions {
  readonly askId: string
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  readonly retryDelayMs?: number
  readonly maxSseReconnects?: number
  readonly pollIntervalMs?: number
  readonly maxPollAttempts?: number
  readonly onProgress?: (label: string, stage: string) => void
  /** Refetches the authorized conversation projection; returns true once the turn is terminal. */
  readonly onRefresh: () => Promise<boolean>
}

export interface ObserveAskTurnResult {
  readonly mode: "sse" | "polled" | "aborted" | "bounded_stop"
  readonly lastEventId?: string
}

interface SseAttemptResult {
  readonly outcome: "terminal" | "aborted" | "fallback" | "retry"
  readonly lastEventId?: string
  readonly retryMs: number
}

function waitMs(ms: number, signal?: AbortSignal): Promise<boolean> {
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

async function runBoundedPolling(options: ObserveAskTurnOptions, lastEventId?: string): Promise<ObserveAskTurnResult> {
  const intervalMs = options.pollIntervalMs ?? 1_500
  const maxAttempts = options.maxPollAttempts ?? 60

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.signal?.aborted) return { mode: "aborted", lastEventId }
    const terminal = await options.onRefresh().catch(() => false)
    if (terminal) return { mode: "polled", lastEventId }
    if (attempt + 1 >= maxAttempts) break
    if (!(await waitMs(intervalMs, options.signal))) return { mode: "aborted", lastEventId }
  }
  return { mode: "bounded_stop", lastEventId }
}

async function trySseObserver(
  options: ObserveAskTurnOptions,
  streamUrl: string,
  cursor: { readonly lastEventId?: string; readonly retryMs: number },
): Promise<SseAttemptResult> {
  let sawTerminal = false
  let nextEventId = cursor.lastEventId
  let nextRetryMs = cursor.retryMs
  try {
    const res = await openSseStream(streamUrl, {
      lastEventId: nextEventId,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      onRetry: (ms) => {
        nextRetryMs = Math.max(50, Math.min(ms, 10_000))
      },
      onEvent: (ev) => {
        if (ev.id !== undefined) nextEventId = ev.id
        // Never stream raw claim prose into the UI; announce safe stage labels only.
        if (ev.event === "ask.claim" || ev.event === "shutdown") return
        if (TERMINAL_ASK_EVENTS.has(ev.event)) sawTerminal = true
        options.onProgress?.(describeProgressStage(ev.event), ev.event)
      },
    })
    if (res.lastEventId !== undefined) nextEventId = res.lastEventId
    return { outcome: sawTerminal ? "terminal" : "retry", lastEventId: nextEventId, retryMs: nextRetryMs }
  } catch (err) {
    if (options.signal?.aborted) return { outcome: "aborted", lastEventId: nextEventId, retryMs: nextRetryMs }
    const fallback = err instanceof SseHttpError && FALLBACK_STATUSES.has(err.status)
    return { outcome: fallback ? "fallback" : "retry", lastEventId: nextEventId, retryMs: nextRetryMs }
  }
}

async function resolveNonRetryOutcome(
  options: ObserveAskTurnOptions,
  attempt: SseAttemptResult,
): Promise<ObserveAskTurnResult | null> {
  if (attempt.outcome === "aborted") return { mode: "aborted", lastEventId: attempt.lastEventId }
  if (attempt.outcome === "fallback") return runBoundedPolling(options, attempt.lastEventId)
  if (attempt.outcome === "terminal") {
    const done = await options.onRefresh().catch(() => false)
    return done ? { mode: "sse", lastEventId: attempt.lastEventId } : runBoundedPolling(options, attempt.lastEventId)
  }
  return null
}

export async function observeAskTurn(options: ObserveAskTurnOptions): Promise<ObserveAskTurnResult> {
  const streamUrl = `/v1/asks/${encodeURIComponent(options.askId)}/events`
  const maxReconnects = options.maxSseReconnects ?? 3
  let lastEventId: string | undefined
  let retryMs = options.retryDelayMs ?? 300

  for (let i = 0; i <= maxReconnects; i += 1) {
    if (options.signal?.aborted) return { mode: "aborted", lastEventId }
    const attempt = await trySseObserver(options, streamUrl, { lastEventId, retryMs })
    lastEventId = attempt.lastEventId
    retryMs = attempt.retryMs
    const settled = await resolveNonRetryOutcome(options, attempt)
    if (settled) return settled
    if (await options.onRefresh().catch(() => false)) return { mode: "sse", lastEventId }
    if (i < maxReconnects && !(await waitMs(retryMs, options.signal))) {
      return { mode: "aborted", lastEventId }
    }
  }

  return runBoundedPolling(options, lastEventId)
}
