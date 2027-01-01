import type { Clock } from "../../domain/clock"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { quarantineDispatchReservationInDb } from "../usage/quarantine-sql"

const UNKNOWN_OUTCOME_CODE = "unknown_dispatch_outcome"
const UNKNOWN_OUTCOME_MSG = "Dispatch outcome unknown after interruption; quarantined for reconciliation."

export interface ReconcileTerminalAskJobInput {
  readonly workspaceId: string
  readonly jobId: string
  readonly terminalJobState: "failed" | "dead" | "canceled"
  readonly nowIso: string
  readonly errorCode: string
  readonly errorMessage: string
}

export interface StrandedRepairReport {
  readonly repairedTurns: number
  readonly repairedAsks: number
  readonly quarantinedDispatches: number
  readonly releasedReservations: number
}

function quarantineOneDispatchRowInDb(
  db: SqlDbLike,
  row: { readonly workspaceId: string; readonly id: string; readonly conversationId: string; readonly jobId: string; readonly reservationId: string; readonly reservedMicros: number; readonly nowIso: string },
): number {
  const q = quarantineDispatchReservationInDb(db, {
    workspaceId: row.workspaceId, conversationId: row.conversationId, jobId: row.jobId,
    reservationId: row.reservationId, fallbackMicros: row.reservedMicros, nowIso: row.nowIso,
  })
  const nextState = q.status === "already_settled" ? "settled" : "quarantined"
  const changed = db
    .prepare("update conversation_dispatch set state = ?, finished_at = ? where workspace_id = ? and id = ? and state = 'dispatched'")
    .run(nextState, row.nowIso, row.workspaceId, row.id).changes
  return changed > 0 && q.status === "quarantined" && q.inserted ? q.micros : 0
}

function quarantineInFlightDispatchesInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly jobId: string; readonly nowIso: string },
): { readonly count: number; readonly micros: number } {
  const { workspaceId, jobId, nowIso } = params
  const inflight = db
    .prepare("select id, conversation_id, reservation_id, reserved_micros from conversation_dispatch where workspace_id = ? and job_id = ? and state = 'dispatched'")
    .all(workspaceId, jobId) as { readonly id: string; readonly conversation_id: string; readonly reservation_id: string; readonly reserved_micros: number }[]
  let count = 0
  let micros = 0
  for (const row of inflight) {
    const added = quarantineOneDispatchRowInDb(db, {
      workspaceId, id: row.id, conversationId: row.conversation_id, jobId,
      reservationId: row.reservation_id, reservedMicros: row.reserved_micros, nowIso,
    })
    if (added > 0) {
      count += 1
      micros += added
    }
  }
  return { count, micros }
}

function readSettledAskCost(db: SqlDbLike, workspaceId: string, askId: string): number {
  const row = db
    .prepare("select coalesce(sum(cost_micros), 0) as total from usage_ledger where workspace_id = ? and ask_id = ?")
    .get(workspaceId, askId) as { readonly total: number }
  return row.total
}

function emitAskFailedIfChanged(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly jobId: string; readonly nowIso: string; readonly targetState: "failed" | "canceled" },
): void {
  const { workspaceId, jobId, nowIso, targetState } = params
  const nextSeq = (
    db
      .prepare("select coalesce(max(seq), 0) + 1 as s from job_event where workspace_id = ? and job_id = ?")
      .get(workspaceId, jobId) as { readonly s: number }
  ).s
  db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, 'ask.failed', ?)").run(
    workspaceId, jobId, nextSeq, nowIso, JSON.stringify({ state: targetState }),
  )
}

export function reconcileTerminalAskJobInDb(
  db: SqlDbLike,
  input: ReconcileTerminalAskJobInput,
): { readonly quarantinedDispatches: number; readonly releasedReservations: number } {
  const { workspaceId, jobId, terminalJobState, nowIso, errorCode, errorMessage } = input
  const targetState = terminalJobState === "canceled" ? "canceled" : "failed"
  const quarantined = quarantineInFlightDispatchesInDb(db, { workspaceId, jobId, nowIso })
  const releasedReservations = db
    .prepare("update usage_reservation set state = 'released' where workspace_id = ? and job_id = ? and state = 'held'")
    .run(workspaceId, jobId).changes

  const turn = db
    .prepare("select id, ask_id from conversation_turn where workspace_id = ? and job_id = ?")
    .get(workspaceId, jobId) as { readonly id: string; readonly ask_id: string } | undefined
  const jobRow = turn
    ? undefined
    : (db.prepare("select idempotency_key from job where workspace_id = ? and id = ? and type = 'ask.run'").get(workspaceId, jobId) as
        | { readonly idempotency_key: string }
        | undefined)
  const askId = turn?.ask_id ?? jobRow?.idempotency_key
  if (!askId) return { quarantinedDispatches: quarantined.count, releasedReservations }

  const askChanged = db
    .prepare("update ask set state = ?, finished_at = coalesce(finished_at, ?) where workspace_id = ? and id = ? and state in ('queued', 'running')")
    .run(targetState, nowIso, workspaceId, askId).changes
  if (askChanged > 0) {
    emitAskFailedIfChanged(db, { workspaceId, jobId, nowIso, targetState })
  }

  if (turn) {
    const settled = readSettledAskCost(db, workspaceId, askId)
    const effectiveCode = quarantined.micros > 0 ? UNKNOWN_OUTCOME_CODE : errorCode
    const effectiveMsg = quarantined.micros > 0 ? UNKNOWN_OUTCOME_MSG : errorMessage
    db.prepare(
      `update conversation_turn
       set state = case when state in ('queued', 'running') then ? else state end,
           settled_cost_micros = ?,
           quarantined_micros = quarantined_micros + ?,
           reconciliation_state = case when ? > 0 then 'quarantined' else reconciliation_state end,
           error_code = coalesce(error_code, ?),
           error_message = coalesce(error_message, ?),
           finished_at = coalesce(finished_at, ?)
       where workspace_id = ? and id = ?`,
    ).run(targetState, settled, quarantined.micros, quarantined.micros, effectiveCode, effectiveMsg, nowIso, workspaceId, turn.id)
  }
  return { quarantinedDispatches: quarantined.count, releasedReservations }
}

function repairStrandedTurnsInDb(db: SqlDbLike, nowIso: string): {
  readonly repairedTurns: number
  readonly quarantinedDispatches: number
  readonly releasedReservations: number
} {
  const rows = db
    .prepare(
      `select ct.workspace_id, ct.id as turn_id, ct.ask_id, ct.job_id,
              j.state as job_state, a.state as ask_state
       from conversation_turn ct
       join job j on j.workspace_id = ct.workspace_id and j.id = ct.job_id
       join ask a on a.workspace_id = ct.workspace_id and a.id = ct.ask_id
       where ct.state in ('queued', 'running') and j.state in ('succeeded', 'failed', 'dead', 'canceled')`,
    )
    .all() as {
    readonly workspace_id: string
    readonly turn_id: string
    readonly ask_id: string
    readonly job_id: string
    readonly job_state: "succeeded" | "failed" | "dead" | "canceled"
    readonly ask_state: string
  }[]

  let repairedTurns = 0
  let quarantinedDispatches = 0
  let releasedReservations = 0
  for (const row of rows) {
    if (row.job_state === "succeeded" && (row.ask_state === "completed" || row.ask_state === "partial" || row.ask_state === "abstained")) {
      const settled = readSettledAskCost(db, row.workspace_id, row.ask_id)
      db.prepare("update conversation_turn set state = ?, settled_cost_micros = ?, finished_at = coalesce(finished_at, ?) where workspace_id = ? and id = ?").run(
        row.ask_state, settled, nowIso, row.workspace_id, row.turn_id,
      )
      repairedTurns += 1
      continue
    }
    const termState = row.job_state === "canceled" ? "canceled" : "failed"
    const res = reconcileTerminalAskJobInDb(db, {
      workspaceId: row.workspace_id,
      jobId: row.job_id,
      terminalJobState: termState,
      nowIso,
      errorCode: "stranded_turn_repaired",
      errorMessage: "Turn terminated during startup recovery.",
    })
    repairedTurns += 1
    quarantinedDispatches += res.quarantinedDispatches
    releasedReservations += res.releasedReservations
  }
  return { repairedTurns, quarantinedDispatches, releasedReservations }
}

function repairDanglingDispatchesAndHoldsInDb(db: SqlDbLike, nowIso: string): {
  readonly quarantinedDispatches: number
  readonly releasedReservations: number
} {
  const dangling = db
    .prepare(
      `select cd.workspace_id, cd.id, cd.conversation_id, cd.turn_id, cd.job_id, cd.reservation_id, cd.reserved_micros
       from conversation_dispatch cd
       join job j on j.workspace_id = cd.workspace_id and j.id = cd.job_id
       where cd.state = 'dispatched' and j.state in ('succeeded', 'failed', 'dead', 'canceled')`,
    )
    .all() as {
    readonly workspace_id: string
    readonly id: string
    readonly conversation_id: string
    readonly turn_id: string
    readonly job_id: string
    readonly reservation_id: string
    readonly reserved_micros: number
  }[]

  let quarantinedDispatches = 0
  for (const row of dangling) {
    const added = quarantineOneDispatchRowInDb(db, {
      workspaceId: row.workspace_id, id: row.id, conversationId: row.conversation_id, jobId: row.job_id,
      reservationId: row.reservation_id, reservedMicros: row.reserved_micros, nowIso,
    })
    if (added === 0) continue
    quarantinedDispatches += 1
    db.prepare(
      `update conversation_turn
       set quarantined_micros = quarantined_micros + ?, reconciliation_state = 'quarantined',
           error_code = coalesce(error_code, ?), error_message = coalesce(error_message, ?)
       where workspace_id = ? and id = ?`,
    ).run(added, UNKNOWN_OUTCOME_CODE, UNKNOWN_OUTCOME_MSG, row.workspace_id, row.turn_id)
  }

  const releasedReservations = db
    .prepare(
      `update usage_reservation set state = 'released'
       where state = 'held' and job_id is not null
         and exists (
           select 1 from job j
           where j.workspace_id = usage_reservation.workspace_id and j.id = usage_reservation.job_id
             and j.state in ('succeeded', 'failed', 'dead', 'canceled')
         )`,
    )
    .run().changes
  return { quarantinedDispatches, releasedReservations }
}

export function repairStrandedChatState(writer: SqlWriterLike, clock: Clock): Promise<StrandedRepairReport> {
  const nowIso = clock.now().toISOString()
  return writer.write((db) => {
    const turns = repairStrandedTurnsInDb(db, nowIso)
    const standaloneAsks = db
      .prepare(
        `select a.workspace_id, a.id as ask_id, j.id as job_id, j.state as job_state
         from ask a
         join job j on j.workspace_id = a.workspace_id and j.type = 'ask.run' and j.idempotency_key = a.id
         where a.state in ('queued', 'running') and j.state in ('failed', 'dead', 'canceled')`,
      )
      .all() as { readonly workspace_id: string; readonly ask_id: string; readonly job_id: string; readonly job_state: "failed" | "dead" | "canceled" }[]

    let repairedAsks = 0
    for (const row of standaloneAsks) {
      reconcileTerminalAskJobInDb(db, {
        workspaceId: row.workspace_id,
        jobId: row.job_id,
        terminalJobState: row.job_state,
        nowIso,
        errorCode: "stranded_ask_repaired",
        errorMessage: "Ask terminated during startup recovery.",
      })
      repairedAsks += 1
    }
    const extra = repairDanglingDispatchesAndHoldsInDb(db, nowIso)
    return {
      repairedTurns: turns.repairedTurns,
      repairedAsks,
      quarantinedDispatches: turns.quarantinedDispatches + extra.quarantinedDispatches,
      releasedReservations: turns.releasedReservations + extra.releasedReservations,
    }
  })
}
