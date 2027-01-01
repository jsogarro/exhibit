import type { Hasher, Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"
import { evaluatePinnedScope } from "./editions"
import { reconcileTerminalAskJobInDb } from "./recovery"

export interface LeaseFence {
  readonly workerId: string
  readonly attempt: number
}

export interface ConversationDispatchContext {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly askId: Id<"ask">
  readonly conversationId: Id<"cnv">
  readonly turnId: Id<"trn">
  readonly principal: Principal
  readonly lease?: LeaseFence
}

export type JobFenceState = "fenced" | "canceled" | "lease_lost"

export type StartTurnOutcome =
  | { readonly status: "started" }
  | { readonly status: "lease_lost" }
  | { readonly status: "canceled" }
  | { readonly status: "inactive" }
  | { readonly status: "failed"; readonly code: string; readonly message: string }

export function extractOwnerUserId(principal: Principal): string | null {
  if (principal.kind === "system") return principal.actAs.userId
  if (principal.kind === "share") return null
  return principal.userId
}

export function inspectJobFenceInDb(
  db: SqlDbLike,
  ctx: Pick<ConversationDispatchContext, "workspaceId" | "jobId" | "lease">,
  nowIso: string,
): JobFenceState {
  if (ctx.lease) {
    const row = db
      .prepare(
        `select cancel_requested_at, lease_expires_at from job
         where workspace_id = ? and id = ? and state = 'leased'
           and lease_owner = ? and attempts = ?`,
      )
      .get(ctx.workspaceId, ctx.jobId, ctx.lease.workerId, ctx.lease.attempt) as
      | { readonly cancel_requested_at: string | null; readonly lease_expires_at: string | null }
      | undefined
    if (!row || row.lease_expires_at === null || row.lease_expires_at <= nowIso) return "lease_lost"
    return row.cancel_requested_at === null ? "fenced" : "canceled"
  }
  const row = db
    .prepare("select cancel_requested_at from job where workspace_id = ? and id = ? and state in ('queued', 'leased')")
    .get(ctx.workspaceId, ctx.jobId) as { readonly cancel_requested_at: string | null } | undefined
  if (!row) return "lease_lost"
  return row.cancel_requested_at === null ? "fenced" : "canceled"
}

export function isJobFencedInDb(db: SqlDbLike, ctx: ConversationDispatchContext, nowIso: string): boolean {
  return inspectJobFenceInDb(db, ctx, nowIso) === "fenced"
}

export function reconcileFencedFailureInTxHelper(
  db: SqlDbLike,
  ctx: ConversationDispatchContext,
  params: { readonly state?: "failed" | "canceled"; readonly nowIso: string; readonly code: string; readonly message: string },
): JobFenceState {
  const fence = inspectJobFenceInDb(db, ctx, params.nowIso)
  if (fence !== "fenced") return fence
  reconcileTerminalAskJobInDb(db, {
    workspaceId: ctx.workspaceId,
    jobId: ctx.jobId,
    terminalJobState: params.state ?? "failed",
    nowIso: params.nowIso,
    errorCode: params.code,
    errorMessage: params.message,
  })
  return "fenced"
}

export function startTurnInTxHelper(
  db: SqlDbLike,
  params: { readonly ctx: ConversationDispatchContext; readonly hasher: Hasher; readonly nowIso: string },
): StartTurnOutcome {
  const { ctx, hasher, nowIso } = params
  const fence = inspectJobFenceInDb(db, ctx, nowIso)
  if (fence !== "fenced") return { status: fence }

  const turn = db
    .prepare(
      `select ct.owner_id, ct.state, c.source_count
       from conversation_turn ct
       join conversation c on c.workspace_id = ct.workspace_id and c.id = ct.conversation_id
       where ct.workspace_id = ? and ct.id = ? and ct.conversation_id = ?`,
    )
    .get(ctx.workspaceId, ctx.turnId, ctx.conversationId) as
    | { readonly owner_id: string; readonly state: string; readonly source_count: number }
    | undefined
  if (!turn) return { status: "inactive" }
  if (turn.state === "canceled") return { status: "canceled" }
  if (turn.state !== "queued") return { status: "inactive" }

  const ownerId = extractOwnerUserId(ctx.principal)
  if (!ownerId || ownerId !== turn.owner_id) {
    const message = "Conversation owner authorization failed before start."
    reconcileFencedFailureInTxHelper(db, ctx, { nowIso, code: "forbidden", message })
    return { status: "failed", code: "forbidden", message }
  }
  const scope = evaluatePinnedScope(db, {
    workspaceId: ctx.workspaceId,
    conversationId: ctx.conversationId,
    expectedSourceCount: turn.source_count,
    hasher,
  })
  if (scope.scopeStatus !== "valid") {
    const message = "Pinned conversation sources changed or became unavailable before start."
    reconcileFencedFailureInTxHelper(db, ctx, { nowIso, code: "scope_stale", message })
    return { status: "failed", code: "scope_stale", message }
  }
  const changed = db
    .prepare("update conversation_turn set state = 'running', started_at = ? where workspace_id = ? and id = ? and state = 'queued'")
    .run(nowIso, ctx.workspaceId, ctx.turnId).changes
  return changed > 0 ? { status: "started" } : { status: "inactive" }
}
