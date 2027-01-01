import type Database from "better-sqlite3"

import type { CallRecord, UsageReservation } from "../../application/ports/gateway"
import type { UsageStore } from "../../application/usage/meter"
import { reconcileQuarantinedReservationInDb } from "../../application/usage/quarantine-sql"
import { reserveInSqlDb } from "../../application/usage/reserve-sql"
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

export function createSqliteUsageStore(writer: CatalogWriter): UsageStore {
  return {
    reserveInTx: (input) => writer.write((db) => reserveInSqlDb(db, input)),
    recordHopInTx: (call) => writer.write((db) => { insertUsageLedgerRow(db, call) }),
    settleInTx: (reservation: UsageReservation, call: CallRecord) =>
      writer.write((db) => {
        insertUsageLedgerRow(db, call)
        db.prepare(
          "update usage_reservation set state = 'settled' where workspace_id = ? and id = ? and state = 'held'",
        ).run(reservation.workspaceId, reservation.id)
        reconcileQuarantinedReservationInDb(db, {
          workspaceId: reservation.workspaceId,
          reservationId: reservation.id,
          nowIso: call.createdAt,
        })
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
