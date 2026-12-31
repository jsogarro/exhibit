import type { BudgetDenied } from "../ports/gateway"

export type UsageLimitScope = "workspace" | "user" | "api_key"
export type UsageLimitPeriod = "day" | "month"
export type UsageLimitMode = "block" | "warn"

export interface UsageCapWarning {
  readonly scope: UsageLimitScope
  readonly scopeId: string
  readonly period: UsageLimitPeriod
  readonly limitMicros: number
  readonly projectedMicros: number
}

export function utcDayBounds(now: Date): { readonly startIso: string; readonly endIso: string } {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const d = now.getUTCDate()
  const start = new Date(Date.UTC(y, m, d, 0, 0, 0, 0))
  const end = new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0))
  return { startIso: start.toISOString(), endIso: end.toISOString() }
}

export function utcMonthBounds(now: Date): { readonly startIso: string; readonly endIso: string } {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const start = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0))
  const end = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0))
  return { startIso: start.toISOString(), endIso: end.toISOString() }
}

export function utcPeriodBounds(
  now: Date,
  period: UsageLimitPeriod,
): { readonly startIso: string; readonly endIso: string } {
  return period === "day" ? utcDayBounds(now) : utcMonthBounds(now)
}

export function secondsUntilIso(nowMs: number, endIso: string): number {
  const diff = Math.ceil((Date.parse(endIso) - nowMs) / 1000)
  return Math.max(1, Number.isFinite(diff) ? diff : 60)
}

export class BudgetExhaustedError extends Error {
  readonly code = "budget_exhausted" as const
  readonly status = 429 as const
  readonly reason: BudgetDenied["reason"]
  readonly remainingMicros: number
  readonly retryAfterSeconds: number

  constructor(denied: BudgetDenied, message?: string) {
    super(
      message ??
        (denied.reason === "cap"
          ? "Spend cap exceeded for the current UTC period"
          : "Job budget exceeded"),
    )
    this.name = "BudgetExhaustedError"
    this.reason = denied.reason
    this.remainingMicros = denied.remainingMicros
    this.retryAfterSeconds = Math.max(1, denied.retryAfterSeconds ?? 60)
  }
}
