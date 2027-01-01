import type { Hasher, Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"
import type { UsageReservation } from "../ports/gateway"
import { DEFAULT_RESERVATION_TTL_MS } from "../usage/meter"
import {
  extractOwnerUserId,
  inspectJobFenceInDb,
  isJobFencedInDb,
  reconcileFencedFailureInTxHelper,
  startTurnInTxHelper,
  type ConversationDispatchContext,
  type JobFenceState,
  type LeaseFence,
  type StartTurnOutcome,
} from "./dispatch-fence"
import { evaluatePinnedScope } from "./editions"

export {
  inspectJobFenceInDb,
  isJobFencedInDb,
  reconcileFencedFailureInTxHelper,
  startTurnInTxHelper,
  type ConversationDispatchContext,
  type JobFenceState,
  type LeaseFence,
  type StartTurnOutcome,
}

export interface TurnMetaRow {
  readonly conversation_id: string
  readonly owner_id: string
  readonly seq: number
  readonly state: string
  readonly starting_reservation_id: string | null
  readonly destination_fingerprint: string
  readonly thread_limit_micros: number | null
  readonly source_count: number
}

interface RawRsvRow {
  readonly id: string
  readonly workspace_id: string
  readonly job_id: string | null
  readonly user_id: string | null
  readonly api_key_id: string | null
  readonly task: string
  readonly micros: number
  readonly state: string
  readonly created_at: string
  readonly expires_at: string
}

export function loadValidTurnAndScopeInDb(
  db: SqlDbLike,
  params: {
    readonly ctx: ConversationDispatchContext
    readonly hasher: Hasher
    readonly allowedStates: readonly string[]
    readonly nowIso: string
  },
): {
  readonly turn: TurnMetaRow
  readonly allowedVersionIds: ReadonlySet<string>
  readonly pinnedRevisionsByVersionId: ReadonlyMap<string, string>
} | null {
  const { ctx, hasher, allowedStates, nowIso } = params
  if (!isJobFencedInDb(db, ctx, nowIso)) return null
  const turn = db
    .prepare(
      `select ct.conversation_id, ct.owner_id, ct.seq, ct.state, ct.starting_reservation_id,
              ct.destination_fingerprint, ct.thread_limit_micros, c.source_count
       from conversation_turn ct
       join conversation c on c.workspace_id = ct.workspace_id and c.id = ct.conversation_id
       where ct.workspace_id = ? and ct.id = ? and ct.conversation_id = ?`,
    )
    .get(ctx.workspaceId, ctx.turnId, ctx.conversationId) as TurnMetaRow | undefined
  if (!turn || !allowedStates.includes(turn.state)) return null
  const ownerId = extractOwnerUserId(ctx.principal)
  if (!ownerId || ownerId !== turn.owner_id) return null
  const scope = evaluatePinnedScope(db, {
    workspaceId: ctx.workspaceId,
    conversationId: ctx.conversationId,
    expectedSourceCount: turn.source_count,
    hasher,
  })
  if (scope.scopeStatus !== "valid") return null
  const pinnedRevisionsByVersionId = new Map<string, string>()
  for (const s of scope.sources) {
    if (s.status === "valid") pinnedRevisionsByVersionId.set(s.documentVersionId, s.contentRevision)
  }
  return { turn, allowedVersionIds: scope.allowedVersionIds, pinnedRevisionsByVersionId }
}

export function tryClaimStartingReservationInDb(
  db: SqlDbLike,
  params: {
    readonly ctx: ConversationDispatchContext
    readonly startingReservationId: string
    readonly estimateMicros: number
    readonly nowMs: number
    readonly nowIso: string
  },
): UsageReservation | null {
  const { ctx, startingReservationId, estimateMicros, nowMs, nowIso } = params
  const rsv = db
    .prepare("select * from usage_reservation where workspace_id = ? and id = ? and job_id = ?")
    .get(ctx.workspaceId, startingReservationId, ctx.jobId) as RawRsvRow | undefined
  if (rsv?.state !== "held") return null
  const alreadyDispatched = db
    .prepare("select 1 from conversation_dispatch where workspace_id = ? and reservation_id = ?")
    .get(ctx.workspaceId, startingReservationId)
  if (alreadyDispatched) return null
  if (rsv.expires_at <= nowIso || rsv.micros < estimateMicros) {
    db.prepare("update usage_reservation set state = 'released' where workspace_id = ? and id = ? and state = 'held'").run(
      ctx.workspaceId, startingReservationId,
    )
    return null
  }
  const refreshedExpiry = new Date(nowMs + DEFAULT_RESERVATION_TTL_MS).toISOString()
  db.prepare("update usage_reservation set expires_at = ? where workspace_id = ? and id = ? and state = 'held'").run(
    refreshedExpiry, ctx.workspaceId, startingReservationId,
  )
  return {
    id: rsv.id as Id<"rsv">,
    workspaceId: rsv.workspace_id as Id<"ws">,
    jobId: rsv.job_id as Id<"job"> | null,
    userId: rsv.user_id as Id<"usr"> | null,
    apiKeyId: rsv.api_key_id as Id<"key"> | null,
    task: rsv.task as UsageReservation["task"],
    micros: rsv.micros,
    createdAt: rsv.created_at,
    expiresAt: refreshedExpiry,
  }
}

export function sumSettledAskCostInDb(db: SqlDbLike, workspaceId: Id<"ws">, askId: Id<"ask">): number {
  return (
    db
      .prepare("select coalesce(sum(cost_micros), 0) as s from usage_ledger where workspace_id = ? and ask_id = ?")
      .get(workspaceId, askId) as { readonly s: number }
  ).s
}

export function failTurnInTxHelper(
  db: SqlDbLike,
  ctx: ConversationDispatchContext,
  params: { readonly state: "failed" | "canceled"; readonly nowIso: string; readonly code: string; readonly message: string },
): boolean {
  if (!isJobFencedInDb(db, ctx, params.nowIso)) return false
  const settled = sumSettledAskCostInDb(db, ctx.workspaceId, ctx.askId)
  return (
    db
      .prepare(
        `update conversation_turn
         set state = ?, settled_cost_micros = ?, error_code = coalesce(error_code, ?),
             error_message = coalesce(error_message, ?), finished_at = coalesce(finished_at, ?)
         where workspace_id = ? and id = ? and state = 'running'`,
      )
      .run(params.state, settled, params.code, params.message, params.nowIso, ctx.workspaceId, ctx.turnId).changes > 0
  )
}

export function loadPinnedScopeLabelsInDb(
  db: SqlDbLike,
  workspaceId: Id<"ws">,
  conversationId: Id<"cnv">,
): readonly string[] {
  const rows = db
    .prepare(
      `select d.title as doc_title, pub.name as pub_name, ps.name as series_name,
              e.label as edition_label, coalesce(e.period_date, e.published_date) as edition_period
       from conversation_source cs
       join document d on d.workspace_id = cs.workspace_id and d.id = cs.document_id
       left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
       left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
       left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
       where cs.workspace_id = ? and cs.conversation_id = ? and d.deleted_at is null`,
    )
    .all(workspaceId, conversationId) as {
    readonly doc_title: string | null
    readonly pub_name: string | null
    readonly series_name: string | null
    readonly edition_label: string | null
    readonly edition_period: string | null
  }[]
  const labels: string[] = []
  for (const r of rows) {
    for (const val of [r.doc_title, r.pub_name, r.series_name, r.edition_label, r.edition_period]) {
      if (val && val.trim().length > 0) labels.push(val.trim())
    }
  }
  return labels
}
