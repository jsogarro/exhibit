import { ZodError } from "zod"

export const PAGE_TIMEOUT_MS = 60_000
export const RATE_LIMIT_BASE_MS = 15_000
export const DEFAULT_RETRY_BASE_MS = 1_000
export const PRICE_IN_PER_MTOK = 0.25
export const PRICE_OUT_PER_MTOK = 1.5

const RETRY_DELAY_RE = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/
const CONSECUTIVE_FAILURE_LIMIT = 5

export const FAILURE_REASONS = [
  "blocked", "safety", "truncated", "cap", "client_error",
  "rate_limit", "timeout", "parse", "rejected", "skipped", "error",
] as const

export type FailureReason = (typeof FAILURE_REASONS)[number]

const VALID_FAILURE_REASONS = new Set<string>(FAILURE_REASONS)
const NON_RETRYABLE_REASONS = new Set<FailureReason>(["blocked", "safety", "truncated", "cap", "client_error"])
const STREAK_EXCLUDED_REASONS = new Set<FailureReason>(["cap", "safety", "blocked"])

export interface CostPrices { readonly in: number; readonly out: number }

export class NoRetryError extends Error {
  readonly reason?: FailureReason

  constructor(message: string, options?: { readonly reason?: FailureReason; readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = "NoRetryError"
    this.reason = options?.reason
  }
}

export interface RetryClock {
  now(): Date
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
}

export interface RetryOptions {
  readonly attempts?: number
  readonly delay?: (error: unknown, attempt: number) => number
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly clock?: RetryClock
  readonly signal?: AbortSignal
  readonly deadlineAt?: number
}

function getErrorReason(error: unknown): FailureReason | undefined {
  if (!error || typeof error !== "object" || !("reason" in error)) return undefined
  const reason = (error as { readonly reason?: unknown }).reason
  return typeof reason === "string" && VALID_FAILURE_REASONS.has(reason) ? (reason as FailureReason) : undefined
}

function getHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("status" in error)) return undefined
  const status = (error as { readonly status?: unknown }).status
  return typeof status === "number" ? status : undefined
}

function getRetryAfterHeader(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("retryAfter" in error)) return null
  const header = (error as { readonly retryAfter?: unknown }).retryAfter
  return typeof header === "string" && header.trim().length > 0 ? header.trim() : null
}

function extractMessage(error: unknown): string | null {
  if (error instanceof Error) return error.message
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { readonly message?: unknown }).message
    return typeof msg === "string" ? msg : null
  }
  return null
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs?: number): number {
  const trimmed = headerValue?.trim() ?? ""
  if (trimmed.length === 0) return 0
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1_000) : 0
  }
  const dateMs = Date.parse(trimmed)
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - (nowMs ?? Date.now())) : 0
}

// Ported from d816987:lib/ingest/retry.ts:94-116, extended with HTTP Retry-After header support.
export function getServerRetryMs(error: unknown, nowMs?: number): number {
  const headerMs = parseRetryAfterMs(getRetryAfterHeader(error), nowMs)
  const message = extractMessage(error)
  const match = message ? RETRY_DELAY_RE.exec(message) : null
  const seconds = match ? Number(match[1]) : 0
  const bodyMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1_000) : 0
  return Math.max(headerMs, bodyMs)
}

export function isLongCooldown(error: unknown, nowMs?: number): boolean {
  return getServerRetryMs(error, nowMs) > PAGE_TIMEOUT_MS
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof NoRetryError || isLongCooldown(error)) return false
  const reason = getErrorReason(error)
  if (reason && NON_RETRYABLE_REASONS.has(reason)) return false
  const status = getHttpStatus(error)
  return status === undefined ? true : status === 429 || status >= 500
}

export function retryDelayMs(error: unknown, attempt: number, nowMs?: number): number {
  const status = getHttpStatus(error)
  const base = status === 429 ? RATE_LIMIT_BASE_MS : DEFAULT_RETRY_BASE_MS
  return Math.max(base * 2 ** attempt, getServerRetryMs(error, nowMs))
}

function timerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"))
      return
    }
    const onAbort = (): void => { clearTimeout(timer); reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted")) }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve() }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function waitWithClock(ms: number, options: RetryOptions): Promise<void> {
  if (options.sleep) {
    await options.sleep(ms, options.signal)
    return
  }
  if (options.clock?.sleep) {
    await options.clock.sleep(ms, options.signal)
    return
  }
  await timerSleep(ms, options.signal)
}

function clampToDeadline(waitMs: number, deadlineAt: number | undefined, nowMs: number): number | null {
  if (deadlineAt === undefined) return waitMs
  const remaining = deadlineAt - nowMs
  return remaining <= 0 ? null : Math.min(waitMs, remaining)
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted")
  }
}

export async function retry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3
  const nowFn = (): number => (options.clock ? options.clock.now().getTime() : Date.now())
  const delay = options.delay ?? ((err: unknown, attempt: number) => retryDelayMs(err, attempt, nowFn()))

  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    assertNotAborted(options.signal)
    try {
      return await fn()
    } catch (error) {
      lastError = error
      const waitMs =
        isRetryable(error) && attempt + 1 < attempts
          ? clampToDeadline(delay(error, attempt), options.deadlineAt, nowFn())
          : null
      if (waitMs === null) throw error
      await waitWithClock(waitMs, options)
    }
  }
  throw lastError
}

export function failureReason(error: unknown): FailureReason {
  const explicit = getErrorReason(error)
  if (explicit) return explicit
  const status = getHttpStatus(error)
  if (status === 429) return "rate_limit"
  if (status !== undefined && status >= 400 && status < 500) return "client_error"
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "timeout"
  if (error instanceof SyntaxError || error instanceof ZodError) return "parse"
  return "error"
}

export function estimateCost(
  totals: { readonly in: number; readonly out: number },
  prices: CostPrices = { in: PRICE_IN_PER_MTOK, out: PRICE_OUT_PER_MTOK },
): number {
  const cost = (totals.in / 1_000_000) * prices.in + (totals.out / 1_000_000) * prices.out
  return Number(cost.toFixed(6))
}

export function createStopTracker(): {
  recordFailure(reason: FailureReason, error?: unknown): void
  recordSuccess(): void
  readonly stopped: boolean
  readonly cooldownStop: boolean
} {
  let streak = 0
  let stopped = false
  let cooldownStop = false

  return {
    recordFailure(reason: FailureReason, error?: unknown) {
      if (error !== undefined && isLongCooldown(error)) {
        stopped = true
        cooldownStop = true
        return
      }
      if (!STREAK_EXCLUDED_REASONS.has(reason)) {
        streak += 1
        if (streak >= CONSECUTIVE_FAILURE_LIMIT) stopped = true
      }
    },
    recordSuccess() { streak = 0 },
    get stopped() { return stopped },
    get cooldownStop() { return cooldownStop },
  }
}
