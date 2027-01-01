import type { SqlDbLike } from "../deletion/types"
import type { UsageLimitScope } from "./caps"

export interface QuarantineDispatchInput {
  readonly workspaceId: string
  readonly conversationId: string | null
  readonly jobId: string | null
  readonly reservationId: string
  readonly fallbackMicros: number
  readonly nowIso: string
}

export type QuarantineDispatchOutcome =
  | { readonly status: "already_settled"; readonly micros: 0 }
  | { readonly status: "quarantined"; readonly inserted: boolean; readonly micros: number }

interface RawReservationMeta {
  readonly job_id: string | null
  readonly user_id: string | null
  readonly api_key_id: string | null
  readonly micros: number
  readonly state: string
  readonly created_at: string
}

export function quarantineDispatchReservationInDb(
  db: SqlDbLike,
  input: QuarantineDispatchInput,
): QuarantineDispatchOutcome {
  const { workspaceId, conversationId, jobId, reservationId, fallbackMicros, nowIso } = input
  const rsv = db
    .prepare(
      "select job_id, user_id, api_key_id, micros, state, created_at from usage_reservation where workspace_id = ? and id = ?",
    )
    .get(workspaceId, reservationId) as RawReservationMeta | undefined
  if (rsv?.state === "settled") {
    return { status: "already_settled", micros: 0 }
  }
  const micros = rsv ? rsv.micros : fallbackMicros
  db.prepare(
    "update usage_reservation set state = 'released' where workspace_id = ? and id = ? and state = 'held'",
  ).run(workspaceId, reservationId)
  const res = db
    .prepare(
      `insert or ignore into usage_quarantine (
         workspace_id, reservation_id, conversation_id, job_id, user_id, api_key_id, micros, state, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, 'quarantined', ?)`,
    )
    .run(
      workspaceId,
      reservationId,
      conversationId,
      rsv?.job_id ?? jobId,
      rsv?.user_id ?? null,
      rsv?.api_key_id ?? null,
      micros,
      rsv?.created_at ?? nowIso,
    )
  return { status: "quarantined", inserted: res.changes > 0, micros: res.changes > 0 ? micros : 0 }
}

function syncSurvivingTurnOnReconcileInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly reservationId: string; readonly nowIso: string },
): void {
  const { workspaceId, reservationId, nowIso } = params
  const dispatch = db
    .prepare(
      "select id, turn_id, job_id from conversation_dispatch where workspace_id = ? and reservation_id = ? and state = 'quarantined'",
    )
    .get(workspaceId, reservationId) as { readonly id: string; readonly turn_id: string; readonly job_id: string } | undefined
  if (!dispatch) return

  db.prepare(
    `update conversation_dispatch
     set state = 'reconciled', finished_at = coalesce(finished_at, ?)
     where workspace_id = ? and id = ? and state = 'quarantined'`,
  ).run(nowIso, workspaceId, dispatch.id)

  const settled = (
    db
      .prepare("select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and job_id = ?")
      .get(workspaceId, dispatch.job_id) as { readonly s: number }
  ).s
  const remaining = (
    db
      .prepare(
        `select coalesce(sum(reserved_micros), 0) as q
         from conversation_dispatch
         where workspace_id = ? and turn_id = ? and state = 'quarantined'`,
      )
      .get(workspaceId, dispatch.turn_id) as { readonly q: number }
  ).q
  db.prepare(
    `update conversation_turn
     set settled_cost_micros = ?,
         quarantined_micros = ?,
         reconciliation_state = case when ? = 0 then 'reconciled' else 'quarantined' end
     where workspace_id = ? and id = ?`,
  ).run(settled, remaining, remaining, workspaceId, dispatch.turn_id)
}

export function reconcileQuarantinedReservationInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly reservationId: string; readonly nowIso: string },
): boolean {
  const { workspaceId, reservationId, nowIso } = params
  const reconciled = db
    .prepare(
      `update usage_quarantine
       set state = 'reconciled', reconciled_at = ?
       where workspace_id = ? and reservation_id = ? and state = 'quarantined'`,
    )
    .run(nowIso, workspaceId, reservationId).changes
  if (reconciled > 0) {
    db.prepare(
      "update usage_reservation set state = 'settled' where workspace_id = ? and id = ? and state in ('held', 'released')",
    ).run(workspaceId, reservationId)
    syncSurvivingTurnOnReconcileInDb(db, { workspaceId, reservationId, nowIso })
    return true
  }

  // Linked Chat dispatches whose hold expired/released before late settlement must record 'settled' so crash recovery cannot double-charge.
  const linkedDispatch = db
    .prepare("select 1 from conversation_dispatch where workspace_id = ? and reservation_id = ?")
    .get(workspaceId, reservationId)
  if (linkedDispatch) {
    db.prepare(
      "update usage_reservation set state = 'settled' where workspace_id = ? and id = ? and state = 'released'",
    ).run(workspaceId, reservationId)
  }
  return false
}

export function sumQuarantinedWindowSpendInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: string
    readonly scope: UsageLimitScope
    readonly scopeId: string
    readonly startIso: string
    readonly endIso: string
  },
): number {
  const { workspaceId, scope, scopeId, startIso, endIso } = params
  if (scope === "workspace") {
    const row = db
      .prepare(
        `select coalesce(sum(micros), 0) as q from usage_quarantine
         where workspace_id = ? and state = 'quarantined' and created_at >= ? and created_at < ?`,
      )
      .get(workspaceId, startIso, endIso) as { readonly q: number } | null | undefined
    return row?.q ?? 0
  }
  const col = scope === "api_key" ? "api_key_id" : "user_id"
  const row = db
    .prepare(
      `select coalesce(sum(micros), 0) as q from usage_quarantine
       where workspace_id = ? and ${col} = ? and state = 'quarantined' and created_at >= ? and created_at < ?`,
    )
    .get(workspaceId, scopeId, startIso, endIso) as { readonly q: number } | null | undefined
  return row?.q ?? 0
}
