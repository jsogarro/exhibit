import type { SqlDbLike } from "../deletion/types"
import type { ReservationWarning, UsageReservation } from "../ports/gateway"
import {
  secondsUntilIso,
  type UsageLimitMode,
  type UsageLimitPeriod,
  type UsageLimitScope,
  utcPeriodBounds,
} from "./caps"
import type { UsageReserveTxInput } from "./meter"
import { sumQuarantinedWindowSpendInDb } from "./quarantine-sql"

interface LimitRow {
  readonly scope: UsageLimitScope
  readonly scope_id: string
  readonly period: UsageLimitPeriod
  readonly limit_micros: number
  readonly mode: UsageLimitMode
}

interface SpendWindowParams {
  readonly db: SqlDbLike
  readonly workspaceId: string
  readonly scope: UsageLimitScope
  readonly scopeId: string
  readonly startIso: string
  readonly endIso: string
  readonly nowIso: string
}

export type SqlReserveOutcome =
  | { readonly ok: true; readonly warnings?: readonly ReservationWarning[] }
  | {
      readonly ok: false
      readonly reason: "job_budget" | "thread_budget" | "cap"
      readonly remainingMicros: number
      readonly retryAfterSeconds?: number
    }

function sumScopedSpend(params: SpendWindowParams): number {
  const { db, workspaceId, scope, scopeId, startIso, endIso, nowIso } = params
  const q = sumQuarantinedWindowSpendInDb(db, { workspaceId, scope, scopeId, startIso, endIso })
  if (scope === "workspace") {
    const s = (
      db
        .prepare("select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and created_at >= ? and created_at < ?")
        .get(workspaceId, startIso, endIso) as { readonly s: number }
    ).s
    const h = (
      db
        .prepare("select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and state = 'held' and expires_at > ? and created_at >= ? and created_at < ?")
        .get(workspaceId, nowIso, startIso, endIso) as { readonly h: number }
    ).h
    return s + h + q
  }
  const col = scope === "api_key" ? "api_key_id" : "user_id"
  const s = (
    db
      .prepare(`select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and ${col} = ? and created_at >= ? and created_at < ?`)
      .get(workspaceId, scopeId, startIso, endIso) as { readonly s: number }
  ).s
  const h = (
    db
      .prepare(`select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and ${col} = ? and state = 'held' and expires_at > ? and created_at >= ? and created_at < ?`)
      .get(workspaceId, scopeId, nowIso, startIso, endIso) as { readonly h: number }
  ).h
  return s + h + q
}

function listApplicableLimits(db: SqlDbLike, reservation: UsageReservation): readonly LimitRow[] {
  const rows: LimitRow[] = []
  const stmt = db.prepare(
    "select scope, scope_id, period, limit_micros, mode from usage_limit where workspace_id = ? and scope = ? and scope_id = ?",
  )
  rows.push(...(stmt.all(reservation.workspaceId, "workspace", reservation.workspaceId) as LimitRow[]))
  if (reservation.userId !== null) {
    rows.push(...(stmt.all(reservation.workspaceId, "user", reservation.userId) as LimitRow[]))
  }
  if (reservation.apiKeyId !== null) {
    rows.push(...(stmt.all(reservation.workspaceId, "api_key", reservation.apiKeyId) as LimitRow[]))
  }
  return rows
}

function checkJobBudget(db: SqlDbLike, reservation: UsageReservation, nowIso: string): SqlReserveOutcome | null {
  if (reservation.jobId === null) return null
  const jobRow = db
    .prepare("select budget_micros, spent_micros from job where workspace_id = ? and id = ?")
    .get(reservation.workspaceId, reservation.jobId) as
    | { readonly budget_micros: number | null; readonly spent_micros: number }
    | undefined
  if (!jobRow || jobRow.budget_micros === null) return null
  const heldRow = db
    .prepare("select coalesce(sum(micros), 0) as held from usage_reservation where workspace_id = ? and job_id = ? and state = 'held' and expires_at > ?")
    .get(reservation.workspaceId, reservation.jobId, nowIso) as { readonly held: number }
  const qRow = db
    .prepare("select coalesce(sum(micros), 0) as q from usage_quarantine where workspace_id = ? and job_id = ? and state = 'quarantined'")
    .get(reservation.workspaceId, reservation.jobId) as { readonly q: number } | undefined
  const used = jobRow.spent_micros + heldRow.held + (qRow?.q ?? 0)
  if (used + reservation.micros > jobRow.budget_micros) {
    return {
      ok: false,
      reason: "job_budget",
      remainingMicros: Math.max(0, jobRow.budget_micros - used),
    }
  }
  return null
}

function collectAuthoritativeThreadJobIds(db: SqlDbLike, input: UsageReserveTxInput): {
  readonly jobIds: readonly string[]
  readonly quarantinedMicros: number
} {
  const { reservation, threadBudget } = input
  const set = new Set<string>(threadBudget?.siblingJobIds ?? [])
  if (reservation.jobId !== null) set.add(reservation.jobId)
  let quarantinedMicros = 0
  if (threadBudget?.conversationId) {
    const turnJobs = db
      .prepare("select job_id from conversation_turn where workspace_id = ? and conversation_id = ?")
      .all(reservation.workspaceId, threadBudget.conversationId) as { readonly job_id: string }[]
    for (const row of turnJobs) set.add(row.job_id)
    const qRow = db
      .prepare("select coalesce(sum(micros), 0) as q from usage_quarantine where workspace_id = ? and conversation_id = ? and state = 'quarantined'")
      .get(reservation.workspaceId, threadBudget.conversationId) as { readonly q: number } | undefined
    quarantinedMicros = qRow?.q ?? 0
  }
  return { jobIds: Array.from(set), quarantinedMicros }
}

function checkThreadBudget(db: SqlDbLike, input: UsageReserveTxInput): SqlReserveOutcome | null {
  const { reservation, nowIso, threadBudget } = input
  if (!threadBudget) return null
  const { jobIds, quarantinedMicros } = collectAuthoritativeThreadJobIds(db, input)
  let used = quarantinedMicros
  if (jobIds.length > 0) {
    const placeholders = jobIds.map(() => "?").join(",")
    const spentRow = db
      .prepare(`select coalesce(sum(spent_micros), 0) as s from job where workspace_id = ? and id in (${placeholders})`)
      .get(reservation.workspaceId, ...jobIds) as { readonly s: number }
    const heldRow = db
      .prepare(`select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and job_id in (${placeholders}) and state = 'held' and expires_at > ?`)
      .get(reservation.workspaceId, ...jobIds, nowIso) as { readonly h: number }
    used += spentRow.s + heldRow.h
  }
  if (used + reservation.micros > threadBudget.limitMicros) {
    return {
      ok: false,
      reason: "thread_budget",
      remainingMicros: Math.max(0, threadBudget.limitMicros - used),
    }
  }
  return null
}

function checkUsageCaps(
  db: SqlDbLike,
  reservation: UsageReservation,
  nowIso: string,
): { readonly denied?: SqlReserveOutcome; readonly warnings: readonly ReservationWarning[] } {
  const nowDate = new Date(nowIso)
  const nowMs = nowDate.getTime()
  const warnings: ReservationWarning[] = []
  for (const lim of listApplicableLimits(db, reservation)) {
    const { startIso, endIso } = utcPeriodBounds(nowDate, lim.period)
    const used = sumScopedSpend({
      db, workspaceId: reservation.workspaceId, scope: lim.scope, scopeId: lim.scope_id, startIso, endIso, nowIso,
    })
    const projected = used + reservation.micros
    if (projected <= lim.limit_micros) continue
    if (lim.mode === "block") {
      return {
        denied: {
          ok: false,
          reason: "cap",
          remainingMicros: Math.max(0, lim.limit_micros - used),
          retryAfterSeconds: secondsUntilIso(nowMs, endIso),
        },
        warnings,
      }
    }
    warnings.push({ scope: lim.scope, scopeId: lim.scope_id, period: lim.period, limitMicros: lim.limit_micros, projectedMicros: projected })
  }
  return { warnings }
}

export function reserveInSqlDb(db: SqlDbLike, input: UsageReserveTxInput): SqlReserveOutcome {
  const { reservation, nowIso } = input
  const jobDenied = checkJobBudget(db, reservation, nowIso)
  if (jobDenied) return jobDenied
  const threadDenied = checkThreadBudget(db, input)
  if (threadDenied) return threadDenied
  const caps = checkUsageCaps(db, reservation, nowIso)
  if (caps.denied) return caps.denied

  db.prepare(
    `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
     values (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`,
  ).run(
    reservation.workspaceId, reservation.id, reservation.jobId, reservation.userId,
    reservation.apiKeyId, reservation.task, reservation.micros, reservation.createdAt, reservation.expiresAt,
  )
  return caps.warnings.length > 0 ? { ok: true, warnings: caps.warnings } : { ok: true }
}
