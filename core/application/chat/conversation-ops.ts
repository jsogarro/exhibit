import type { Hasher, Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"
import { quarantineDispatchReservationInDb } from "../usage/quarantine-sql"
import { evaluatePinnedScope } from "./editions"
import { ConversationServiceError } from "./errors"
import { reconcileTerminalAskJobInDb } from "./recovery"
import type { ConversationSummaryView, StopConversationResult, TurnState } from "./turn-types"

export interface RawConversationRow {
  readonly id: string
  readonly title: string | null
  readonly scope_fingerprint: string
  readonly source_count: number
  readonly created_at: string
  readonly updated_at: string
}

export const NOT_FOUND_TITLE = "Conversation not found"

export function buildConversationSummary(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly row: RawConversationRow; readonly hasher: Hasher },
): ConversationSummaryView {
  const { workspaceId, row, hasher } = params
  const scope = evaluatePinnedScope(db, {
    workspaceId,
    conversationId: row.id,
    expectedSourceCount: row.source_count,
    hasher,
  })
  const stats = db
    .prepare(
      `select count(*) as cnt,
              coalesce(sum(settled_cost_micros), 0) as settled,
              coalesce(sum(quarantined_micros), 0) as quarantined
       from conversation_turn where workspace_id = ? and conversation_id = ?`,
    )
    .get(workspaceId, row.id) as { readonly cnt: number; readonly settled: number; readonly quarantined: number }
  const active = db
    .prepare(
      "select id from conversation_turn where workspace_id = ? and conversation_id = ? and state in ('queued', 'running') limit 1",
    )
    .get(workspaceId, row.id) as { readonly id: Id<"trn"> } | undefined
  return {
    id: row.id as Id<"cnv">,
    title: row.title,
    scopeStatus: scope.scopeStatus,
    scopeFingerprint: row.scope_fingerprint,
    sources: scope.sources,
    turnCount: stats.cnt,
    totalSettledCostMicros: stats.settled,
    totalQuarantinedMicros: stats.quarantined,
    activeTurnId: active?.id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function readIdleStopResult(db: SqlDbLike, workspaceId: Id<"ws">, conversationId: string): StopConversationResult {
  const latest = db
    .prepare("select id, ask_id, state from conversation_turn where workspace_id = ? and conversation_id = ? order by seq desc limit 1")
    .get(workspaceId, conversationId) as { readonly id: Id<"trn">; readonly ask_id: Id<"ask">; readonly state: TurnState } | undefined
  return {
    conversationId: conversationId as Id<"cnv">,
    stopped: latest?.state === "canceled",
    turnId: latest?.id ?? null,
    askId: latest?.ask_id ?? null,
    state: latest?.state ?? null,
  }
}

export function stopConversationInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly userId: Id<"usr">; readonly conversationId: string; readonly nowIso: string },
): StopConversationResult {
  const { workspaceId, userId, conversationId, nowIso } = params
  const conv = db
    .prepare("select id from conversation where workspace_id = ? and id = ? and owner_id = ?")
    .get(workspaceId, conversationId, userId)
  if (!conv) throw new ConversationServiceError({ status: 404, code: "not_found", title: NOT_FOUND_TITLE })

  const active = db
    .prepare(
      `select id, ask_id, job_id, state from conversation_turn
       where workspace_id = ? and conversation_id = ? and state in ('queued', 'running') limit 1`,
    )
    .get(workspaceId, conversationId) as { readonly id: Id<"trn">; readonly ask_id: Id<"ask">; readonly job_id: Id<"job">; readonly state: TurnState } | undefined
  if (!active) return readIdleStopResult(db, workspaceId, conversationId)

  db.prepare(
    `update job
     set cancel_requested_at = coalesce(cancel_requested_at, ?),
         state = case when state = 'queued' then 'canceled' else state end,
         finished_at = case when state = 'queued' then ? else finished_at end,
         updated_at = ?
     where workspace_id = ? and id = ? and state in ('queued', 'leased')`,
  ).run(nowIso, nowIso, nowIso, workspaceId, active.job_id)

  reconcileTerminalAskJobInDb(db, {
    workspaceId,
    jobId: active.job_id,
    terminalJobState: "canceled",
    nowIso,
    errorCode: "canceled_by_user",
    errorMessage: "Turn stopped by user.",
  })
  return {
    conversationId: conversationId as Id<"cnv">,
    stopped: true,
    turnId: active.id,
    askId: active.ask_id,
    state: "canceled",
  }
}

function scrubDeletedConversationReplaysInDb(
  db: SqlDbLike,
  workspaceId: Id<"ws">,
  needles: readonly string[],
): void {
  const unique = Array.from(new Set(needles.filter((n) => n.length > 0)))
  if (unique.length === 0) return
  const cond = unique.map(() => "instr(coalesce(response_json, ''), ?) > 0").join(" or ")
  db.prepare(`delete from idempotency_key where workspace_id = ? and (${cond})`).run(workspaceId, ...unique)
}

export function deleteConversationInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly userId: Id<"usr">; readonly conversationId: string; readonly nowIso: string },
): void {
  const { workspaceId, userId, conversationId, nowIso } = params
  const conv = db
    .prepare("select id from conversation where workspace_id = ? and id = ? and owner_id = ?")
    .get(workspaceId, conversationId, userId)
  if (!conv) throw new ConversationServiceError({ status: 404, code: "not_found", title: NOT_FOUND_TITLE })

  const turns = db
    .prepare("select id, ask_id, job_id from conversation_turn where workspace_id = ? and conversation_id = ?")
    .all(workspaceId, conversationId) as { readonly id: string; readonly ask_id: string; readonly job_id: string }[]
  const deletedJson = JSON.stringify({ code: "deleted" })
  const deletedPayloadJson = JSON.stringify({ code: "deleted", conversationId })

  const inflight = db
    .prepare(
      `select job_id, reservation_id, reserved_micros from conversation_dispatch
       where workspace_id = ? and conversation_id = ? and state = 'dispatched'`,
    )
    .all(workspaceId, conversationId) as { readonly job_id: string; readonly reservation_id: string; readonly reserved_micros: number }[]
  for (const row of inflight) {
    quarantineDispatchReservationInDb(db, {
      workspaceId,
      conversationId,
      jobId: row.job_id,
      reservationId: row.reservation_id,
      fallbackMicros: row.reserved_micros,
      nowIso,
    })
  }

  for (const turn of turns) {
    db.prepare(
      `update job
       set cancel_requested_at = case when state in ('queued', 'leased') then coalesce(cancel_requested_at, ?) else cancel_requested_at end,
           state = case when state = 'queued' then 'canceled' else state end,
           finished_at = case when state = 'queued' then ? else finished_at end,
           payload_json = ?,
           result_json = case when result_json is not null then ? else null end,
           error_json = case when error_json is not null then ? else null end,
           updated_at = ?
       where workspace_id = ? and id = ?`,
    ).run(nowIso, nowIso, deletedPayloadJson, deletedJson, deletedJson, nowIso, workspaceId, turn.job_id)
    db.prepare("update job_event set detail_json = ? where workspace_id = ? and job_id = ?").run(
      deletedJson,
      workspaceId,
      turn.job_id,
    )
    db.prepare(
      `update usage_reservation set state = 'released'
       where workspace_id = ? and job_id = ? and state = 'held'
         and not exists (
           select 1 from conversation_dispatch cd
           where cd.workspace_id = usage_reservation.workspace_id and cd.reservation_id = usage_reservation.id and cd.state = 'dispatched'
         )`,
    ).run(workspaceId, turn.job_id)
  }

  scrubDeletedConversationReplaysInDb(db, workspaceId, [
    conversationId,
    ...turns.flatMap((t) => [t.id, t.ask_id]),
  ])

  db.prepare("delete from conversation where workspace_id = ? and id = ? and owner_id = ?").run(workspaceId, conversationId, userId)
  for (const turn of turns) {
    db.prepare("delete from ask where workspace_id = ? and id = ?").run(workspaceId, turn.ask_id)
  }
}
