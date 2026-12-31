import type Database from "better-sqlite3"

import type { CallRecord, ReservationWarning, UsageReservation } from "../../application/ports/gateway"
import {
  secondsUntilIso,
  type UsageLimitMode,
  type UsageLimitPeriod,
  type UsageLimitScope,
  utcPeriodBounds,
} from "../../application/usage/caps"
import type { UsageReserveTxInput, UsageStore } from "../../application/usage/meter"
import type { CatalogWriter } from "../catalog-sqlite/writer"

function insertUsageLedgerRow(db: Database.Database, call: CallRecord): void {
  db.prepare(
    `insert into usage_ledger (
      workspace_id, id, user_id, api_key_id, job_id, ask_id, request_id, task, source,
      rule_table_version, rule_id, model_requested, model_actual, provider_actual, fallback_reason,
      input_tokens, output_tokens, images, audio_ms, latency_ms, cache_hit, cache_key,
      prompt_sha, schema_sha, cost_micros, cost_source, status, created_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    call.workspaceId, call.id, call.userId, call.apiKeyId, call.jobId, call.askId, call.requestId,
    call.task, call.source, call.ruleTableVersion, call.ruleId, call.modelRequested, call.modelActual,
    call.providerActual, call.fallbackReason, call.inputTokens, call.outputTokens, call.images,
    call.audioMs, call.latencyMs, call.cacheHit ? 1 : 0, call.cacheKey, call.promptSha, call.schemaSha,
    call.costMicros, call.costSource, call.status, call.createdAt,
  )
  if (call.jobId !== null && call.costMicros > 0) {
    db.prepare("update job set spent_micros = spent_micros + ? where workspace_id = ? and id = ?").run(
      call.costMicros, call.workspaceId, call.jobId,
    )
  }
}

interface LimitRow {
  readonly scope: UsageLimitScope
  readonly scope_id: string
  readonly period: UsageLimitPeriod
  readonly limit_micros: number
  readonly mode: UsageLimitMode
}

interface SpendWindowParams {
  readonly db: Database.Database
  readonly workspaceId: string
  readonly scope: UsageLimitScope
  readonly scopeId: string
  readonly startIso: string
  readonly endIso: string
  readonly nowIso: string
}

function sumApiKeySpendInWindow(params: SpendWindowParams): number {
  const { db, workspaceId, scopeId, startIso, endIso, nowIso } = params
  // Sum strictly by api_key_id (per-principal cap, never aggregated across other keys of the same user)
  const settled = (
    db
      .prepare(
        "select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and api_key_id = ? and created_at >= ? and created_at < ?",
      )
      .get(workspaceId, scopeId, startIso, endIso) as { readonly s: number }
  ).s
  const held = (
    db
      .prepare(
        "select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and api_key_id = ? and state = 'held' and expires_at > ? and created_at >= ? and created_at < ?",
      )
      .get(workspaceId, scopeId, nowIso, startIso, endIso) as { readonly h: number }
  ).h
  return settled + held
}

function sumPrincipalSpendInWindow(params: SpendWindowParams): number {
  const { db, workspaceId, scope, scopeId, startIso, endIso, nowIso } = params
  if (scope === "api_key") {
    return sumApiKeySpendInWindow(params)
  }
  if (scope === "workspace") {
    const settled = (
      db
        .prepare(
          "select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and created_at >= ? and created_at < ?",
        )
        .get(workspaceId, startIso, endIso) as { readonly s: number }
    ).s
    const held = (
      db
        .prepare(
          "select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and state = 'held' and expires_at > ? and created_at >= ? and created_at < ?",
        )
        .get(workspaceId, nowIso, startIso, endIso) as { readonly h: number }
    ).h
    return settled + held
  }

  const settled = (
    db
      .prepare(
        "select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and user_id = ? and created_at >= ? and created_at < ?",
      )
      .get(workspaceId, scopeId, startIso, endIso) as { readonly s: number }
  ).s
  const held = (
    db
      .prepare(
        "select coalesce(sum(micros), 0) as h from usage_reservation where workspace_id = ? and user_id = ? and state = 'held' and expires_at > ? and created_at >= ? and created_at < ?",
      )
      .get(workspaceId, scopeId, nowIso, startIso, endIso) as { readonly h: number }
  ).h
  return settled + held
}

function listApplicableLimits(
  db: Database.Database,
  reservation: UsageReservation,
): readonly LimitRow[] {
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

function reserveInDb(
  db: Database.Database,
  input: UsageReserveTxInput,
):
  | { readonly ok: true; readonly warnings?: readonly ReservationWarning[] }
  | {
      readonly ok: false
      readonly reason: "job_budget" | "cap"
      readonly remainingMicros: number
      readonly retryAfterSeconds?: number
    } {
  const { reservation, nowIso } = input
  if (reservation.jobId !== null) {
    const jobRow = db
      .prepare("select budget_micros, spent_micros from job where workspace_id = ? and id = ?")
      .get(reservation.workspaceId, reservation.jobId) as
      | { readonly budget_micros: number | null; readonly spent_micros: number }
      | undefined
    if (jobRow && jobRow.budget_micros !== null) {
      const heldRow = db
        .prepare(
          "select coalesce(sum(micros), 0) as held from usage_reservation where workspace_id = ? and job_id = ? and state = 'held' and expires_at > ?",
        )
        .get(reservation.workspaceId, reservation.jobId, nowIso) as { readonly held: number }
      if (jobRow.spent_micros + heldRow.held + reservation.micros > jobRow.budget_micros) {
        return {
          ok: false,
          reason: "job_budget",
          remainingMicros: Math.max(0, jobRow.budget_micros - jobRow.spent_micros - heldRow.held),
        }
      }
    }
  }

  const nowDate = new Date(nowIso)
  const nowMs = nowDate.getTime()
  const limits = listApplicableLimits(db, reservation)
  const warnings: ReservationWarning[] = []

  for (const lim of limits) {
    const { startIso, endIso } = utcPeriodBounds(nowDate, lim.period)
    const used = sumPrincipalSpendInWindow({
      db,
      workspaceId: reservation.workspaceId,
      scope: lim.scope,
      scopeId: lim.scope_id,
      startIso,
      endIso,
      nowIso,
    })
    const projected = used + reservation.micros
    if (projected > lim.limit_micros) {
      if (lim.mode === "block") {
        return {
          ok: false,
          reason: "cap",
          remainingMicros: Math.max(0, lim.limit_micros - used),
          retryAfterSeconds: secondsUntilIso(nowMs, endIso),
        }
      }
      warnings.push({
        scope: lim.scope,
        scopeId: lim.scope_id,
        period: lim.period,
        limitMicros: lim.limit_micros,
        projectedMicros: projected,
      })
    }
  }

  db.prepare(
    `insert into usage_reservation (workspace_id, id, job_id, user_id, api_key_id, task, micros, state, created_at, expires_at)
     values (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`,
  ).run(
    reservation.workspaceId, reservation.id, reservation.jobId, reservation.userId,
    reservation.apiKeyId, reservation.task, reservation.micros, reservation.createdAt, reservation.expiresAt,
  )
  return warnings.length > 0 ? { ok: true, warnings } : { ok: true }
}

export function createSqliteUsageStore(writer: CatalogWriter): UsageStore {
  return {
    reserveInTx: (input) => writer.write((db) => reserveInDb(db, input)),
    recordHopInTx: (call) => writer.write((db) => { insertUsageLedgerRow(db, call) }),
    settleInTx: (reservation: UsageReservation, call: CallRecord) =>
      writer.write((db) => {
        insertUsageLedgerRow(db, call)
        db.prepare(
          "update usage_reservation set state = 'settled' where workspace_id = ? and id = ? and state = 'held'",
        ).run(reservation.workspaceId, reservation.id)
      }),
    releaseInTx: (reservation: UsageReservation) =>
      writer.write((db) => {
        db.prepare(
          "update usage_reservation set state = 'released' where workspace_id = ? and id = ? and state = 'held'",
        ).run(reservation.workspaceId, reservation.id)
      }),
    reapExpiredInTx: (nowIso: string) =>
      writer.write((db) =>
        db.prepare("update usage_reservation set state = 'released' where state = 'held' and expires_at <= ?").run(nowIso).changes,
      ),
  }
}
