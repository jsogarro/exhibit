import type { PackCoverage } from "../../domain/answer/binding"
import type { ExhibitCard } from "../../domain/answer/exhibits"
import type { ReleasedAnswer } from "../../domain/answer/release"
import type { Id, IdGen } from "../../domain/ids"
import {
  filterAuthorizedChatExhibitsInDb,
  projectChatAnswerWithLiveAccessInDb,
  type PinnedScopeAuth,
} from "../ask/release-recheck"
import type { SqlDbLike } from "../deletion/types"
import { principalActorId, toWorkspaceScope, type Principal } from "../local/principal"
import type { PinnedSourceView } from "./editions"
import { ConversationServiceError } from "./errors"

export type TurnState = "queued" | "running" | "completed" | "partial" | "abstained" | "failed" | "canceled"
export type ReconciliationState = "none" | "quarantined" | "reconciled"

export interface ConversationSummaryView {
  readonly id: Id<"cnv">
  readonly title: string | null
  readonly scopeStatus: "valid" | "stale"
  readonly scopeFingerprint: string
  readonly sources: readonly PinnedSourceView[]
  readonly turnCount: number
  readonly totalSettledCostMicros: number
  readonly totalQuarantinedMicros: number
  readonly activeTurnId: Id<"trn"> | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ConversationTurnView {
  readonly id: Id<"trn">
  readonly conversationId: Id<"cnv">
  readonly seq: number
  readonly question: string
  readonly state: TurnState
  readonly askId: Id<"ask">
  readonly jobId: Id<"job">
  readonly retryOfTurnId: Id<"trn"> | null
  readonly answer: ReleasedAnswer | null
  readonly coverage: PackCoverage | null
  readonly exhibits: readonly ExhibitCard[]
  readonly cost: {
    readonly settledMicros: number
    readonly quarantinedMicros: number
    readonly turnLimitMicros: number | null
    readonly threadLimitMicros: number | null
    readonly reconciliationState: ReconciliationState
  }
  readonly error: { readonly code: string; readonly message: string } | null
  readonly createdAt: string
  readonly startedAt: string | null
  readonly finishedAt: string | null
}

export interface ConversationDetailView extends ConversationSummaryView {
  readonly turns: readonly ConversationTurnView[]
  readonly turnsPage: { readonly hasMore: boolean; readonly nextCursor: string | null }
}

export interface StopConversationResult {
  readonly conversationId: Id<"cnv">
  readonly stopped: boolean
  readonly turnId: Id<"trn"> | null
  readonly askId: Id<"ask"> | null
  readonly state: TurnState | null
}

export interface RawTurnRow {
  readonly id: string
  readonly conversation_id: string
  readonly seq: number
  readonly question: string
  readonly state: TurnState
  readonly ask_id: string
  readonly job_id: string
  readonly retry_of_turn_id: string | null
  readonly turn_limit_micros: number | null
  readonly thread_limit_micros: number | null
  readonly settled_cost_micros: number
  readonly quarantined_micros: number
  readonly reconciliation_state: ReconciliationState
  readonly error_code: string | null
  readonly error_message: string | null
  readonly exhibits_json: string
  readonly created_at: string
  readonly started_at: string | null
  readonly finished_at: string | null
  readonly released_json: string | null
  readonly coverage_json: string | null
}

export function requireConversationOwner(principal: Principal): {
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
} {
  if (principal.kind === "share") {
    throw new ConversationServiceError({
      status: 403,
      code: "forbidden",
      title: "Forbidden",
      detail: "Share links cannot access conversations.",
    })
  }
  const owner = principal.kind === "system" ? principal.actAs : principal
  return { workspaceId: owner.workspaceId, userId: owner.userId }
}

export function appendConversationAudit(
  db: SqlDbLike,
  params: {
    readonly idGen: IdGen
    readonly principal: Principal
    readonly requestId: string
    readonly action: string
    readonly targetId: string
    readonly nowIso: string
    readonly details: Readonly<Record<string, string>>
  },
): void {
  const { idGen, principal, requestId, action, targetId, nowIso, details } = params
  const scope = toWorkspaceScope(principal, requestId)
  db.prepare(
    `insert into audit_event
     (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
     select ?, coalesce(max(seq), 0) + 1, ?, ?, ?, ?, ?, 'conversation', ?, 'ok', ?, ?
     from audit_event where workspace_id = ?`,
  ).run(
    scope.workspaceId,
    idGen.next("aud"),
    nowIso,
    scope.actor.kind,
    principalActorId(principal),
    action,
    targetId,
    requestId,
    JSON.stringify(details),
    scope.workspaceId,
  )
}

export function projectTurnRow(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly row: RawTurnRow; readonly pinnedScope: PinnedScopeAuth },
): ConversationTurnView {
  const { workspaceId, row, pinnedScope } = params
  const rawAnswer = row.released_json ? (JSON.parse(row.released_json) as ReleasedAnswer) : null
  const answer = rawAnswer ? projectChatAnswerWithLiveAccessInDb(db, { workspaceId, answer: rawAnswer, pinnedScope }) : null
  const fallbackCoverage =
    pinnedScope.scopeStatus === "valid" && row.coverage_json ? (JSON.parse(row.coverage_json) as PackCoverage) : null
  const coverage = answer ? answer.coverage : fallbackCoverage
  const rawExhibits = JSON.parse(row.exhibits_json) as ExhibitCard[]
  const exhibits = filterAuthorizedChatExhibitsInDb(db, { workspaceId, exhibits: rawExhibits, pinnedScope })
  return {
    id: row.id as Id<"trn">,
    conversationId: row.conversation_id as Id<"cnv">,
    seq: row.seq,
    question: row.question,
    state: row.state,
    askId: row.ask_id as Id<"ask">,
    jobId: row.job_id as Id<"job">,
    retryOfTurnId: row.retry_of_turn_id as Id<"trn"> | null,
    answer,
    coverage,
    exhibits,
    cost: {
      settledMicros: row.settled_cost_micros,
      quarantinedMicros: row.quarantined_micros,
      turnLimitMicros: row.turn_limit_micros,
      threadLimitMicros: row.thread_limit_micros,
      reconciliationState: row.reconciliation_state,
    },
    error: row.error_code ? { code: row.error_code, message: row.error_message ?? row.error_code } : null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}
