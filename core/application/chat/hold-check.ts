import type { RouteDecision } from "../../domain/ai/route"
import type { Id } from "../../domain/ids"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import { DEFAULT_RESERVATION_TTL_MS } from "../usage/meter"
import type { DispatchGateCheck } from "./dispatch-gate"
import { readRemainingCapsInDb, usdCostToMicrosCeil, type RemainingCaps } from "./limits"

export interface DispatchHeldReservationInput {
  readonly id: Id<"rsv">
  readonly jobId: Id<"job"> | null
  readonly task: "answer.plan" | "answer.write"
}

export type DispatchCapsOverrideResult =
  | { readonly ok: true; readonly override?: { readonly remaining: RemainingCaps; readonly requiredAttemptMicros: number } }
  | { readonly ok: false; readonly check: DispatchGateCheck }

interface RawHeldRow {
  readonly job_id: string | null
  readonly user_id: string | null
  readonly api_key_id: string | null
  readonly task: string
  readonly micros: number
  readonly state: string
  readonly expires_at: string
}

function principalTargetIds(principal: Principal): { readonly userId: string | null; readonly apiKeyId: string | null } {
  if (principal.kind === "user") return { userId: principal.userId, apiKeyId: null }
  if (principal.kind === "apiKey") return { userId: principal.userId, apiKeyId: principal.keyId }
  if (principal.kind === "system") return { userId: principal.actAs.userId, apiKeyId: null }
  return { userId: null, apiKeyId: null }
}

function matchesHeldRow(params: {
  readonly row: RawHeldRow | undefined
  readonly ids: { readonly userId: string | null; readonly apiKeyId: string | null }
  readonly held: DispatchHeldReservationInput
  readonly expectedTask: "answer.plan" | "answer.write"
  readonly requiredMicros: number
  readonly nowIso: string
}): boolean {
  const { row, ids, held, expectedTask, requiredMicros, nowIso } = params
  if (row?.state !== "held" || row.expires_at <= nowIso) return false
  if (row.job_id !== held.jobId || row.task !== expectedTask) return false
  return row.user_id === ids.userId && row.api_key_id === ids.apiKeyId && row.micros >= requiredMicros
}

function validatedHeldMicrosInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly ids: { readonly userId: string | null; readonly apiKeyId: string | null }
    readonly held: DispatchHeldReservationInput
    readonly expectedTask: "answer.plan" | "answer.write"
    readonly requiredMicros: number
    readonly nowIso: string
  },
): number | null {
  const { workspaceId, ids, held, expectedTask, requiredMicros, nowIso } = params
  if (held.task !== expectedTask || held.jobId === null) return null
  const row = db
    .prepare(
      `select job_id, user_id, api_key_id, task, micros, state, expires_at
       from usage_reservation where workspace_id = ? and id = ?`,
    )
    .get(workspaceId, held.id) as RawHeldRow | undefined
  if (!matchesHeldRow({ row, ids, held, expectedTask, requiredMicros, nowIso }) || !row) return null

  const dispatched = db
    .prepare("select 1 from conversation_dispatch where workspace_id = ? and reservation_id = ?")
    .get(workspaceId, held.id)
  if (dispatched) return null

  const quarantined = db
    .prepare("select 1 from usage_quarantine where workspace_id = ? and reservation_id = ?")
    .get(workspaceId, held.id)
  return quarantined === undefined ? row.micros : null
}

export function validateDispatchHoldAndReadCapsInDb(
  db: SqlDbLike,
  params: {
    readonly principal: Principal
    readonly now: Date
    readonly held: DispatchHeldReservationInput
    readonly expectedTask: "answer.plan" | "answer.write"
    readonly requiredMicros: number
  },
): { readonly valid: boolean; readonly reservedMicros: number; readonly remaining: RemainingCaps } {
  const { principal, now, held, expectedTask, requiredMicros } = params
  const { workspaceId } = toWorkspaceScope(principal, "chat-dispatch-cap")
  const nowIso = now.toISOString()
  const ids = principalTargetIds(principal)
  const reservedMicros = validatedHeldMicrosInDb(db, {
    workspaceId,
    ids,
    held,
    expectedTask,
    requiredMicros,
    nowIso,
  })
  const valid = reservedMicros !== null
  const remaining = readRemainingCapsInDb(db, {
    workspaceId,
    ids,
    now,
    nowIso,
    excludeReservationId: valid ? held.id : undefined,
  })
  return { valid, reservedMicros: reservedMicros ?? 0, remaining }
}

export function resolveDispatchCapsOverride(
  writer: SqlWriterLike,
  params: {
    readonly principal: Principal
    readonly now: Date
    readonly task: "answer.plan" | "answer.write"
    readonly decision: RouteDecision
    readonly heldReservation?: DispatchHeldReservationInput
    readonly db?: SqlDbLike
  },
): DispatchCapsOverrideResult {
  const { principal, now, task, decision, heldReservation, db } = params
  if (!heldReservation) return { ok: true }
  const attemptMicros = usdCostToMicrosCeil(decision.costCeilingUsd)
  if (attemptMicros === null) {
    return { ok: false, check: { ok: false, code: "budget_exhausted", reason: "Selected route cost ceiling overflows safe spend bounds." } }
  }
  const checkInput = { principal, now, held: heldReservation, expectedTask: task, requiredMicros: attemptMicros }
  const checked = db
    ? validateDispatchHoldAndReadCapsInDb(db, checkInput)
    : writer.readOnly((roDb) => validateDispatchHoldAndReadCapsInDb(roDb, checkInput))
  if (!checked.valid) {
    return {
      ok: false,
      check: { ok: false, code: "budget_exhausted", reason: "Held reservation is missing, expired, mismatched, already used, or insufficient." },
    }
  }
  return {
    ok: true,
    override: {
      remaining: checked.remaining,
      requiredAttemptMicros: Math.max(attemptMicros, checked.reservedMicros),
    },
  }
}

export function attributeHeldReservationToDispatchInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly reservationId: Id<"rsv">; readonly now: Date; readonly nowIso: string },
): number | null {
  const { workspaceId, reservationId, now, nowIso } = params
  const refreshedExpiry = new Date(now.getTime() + DEFAULT_RESERVATION_TTL_MS).toISOString()
  const changed = db
    .prepare(
      `update usage_reservation
       set created_at = ?, expires_at = ?
       where workspace_id = ? and id = ? and state = 'held' and expires_at > ?`,
    )
    .run(nowIso, refreshedExpiry, workspaceId, reservationId, nowIso).changes
  if (changed !== 1) return null
  const row = db
    .prepare("select micros from usage_reservation where workspace_id = ? and id = ?")
    .get(workspaceId, reservationId) as { readonly micros: number } | undefined
  return row ? row.micros : null
}
