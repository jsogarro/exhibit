import type { Hasher, Id, IdGen } from "../../domain/ids"
import { EMPTY_STALE_PINNED_SCOPE } from "../ask/release-recheck"
import type { AskJob } from "../ask/store"
import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"
import type { UsageReservation } from "../ports/gateway"
import { DEFAULT_RESERVATION_TTL_MS } from "../usage/meter"
import { reserveInSqlDb } from "../usage/reserve-sql"
import type { ChatCapabilitiesView } from "./capability"
import { evaluatePinnedScope } from "./editions"
import { ConversationServiceError } from "./errors"
import {
  appendConversationAudit,
  projectTurnRow,
  requireConversationOwner,
  type ConversationTurnView,
  type RawTurnRow,
} from "./turn-types"

const NOT_FOUND_TITLE = "Conversation not found"

function serializePrincipalForAsk(principal: Principal): string {
  const owner = principal.kind === "system" ? principal.actAs : principal
  return JSON.stringify(owner, (_, v: unknown) => (v instanceof Set ? [...v] : v))
}

function validateRetryTargetInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly userId: Id<"usr">; readonly conversationId: string; readonly retryOfTurnId: string },
): void {
  const target = db
    .prepare("select state from conversation_turn where workspace_id = ? and conversation_id = ? and owner_id = ? and id = ?")
    .get(params.workspaceId, params.conversationId, params.userId, params.retryOfTurnId) as { readonly state: string } | undefined
  if (!target) {
    throw new ConversationServiceError({ status: 404, code: "not_found", title: "Retry target turn not found" })
  }
  if (target.state !== "failed" && target.state !== "canceled") {
    throw new ConversationServiceError({
      status: 409,
      code: "conflict",
      title: "Only failed or canceled turns may be retried",
    })
  }
}

export function validateTurnPreconditionsInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly userId: Id<"usr">
    readonly conversationId: string
    readonly retryOfTurnId: string | undefined
    readonly hasher: Hasher
  },
): { readonly nextSeq: number } {
  const { workspaceId, userId, conversationId, retryOfTurnId, hasher } = params
  const conv = db
    .prepare("select id, source_count from conversation where workspace_id = ? and id = ? and owner_id = ?")
    .get(workspaceId, conversationId, userId) as { readonly id: string; readonly source_count: number } | undefined
  if (!conv) {
    throw new ConversationServiceError({ status: 404, code: "not_found", title: NOT_FOUND_TITLE })
  }
  const scope = evaluatePinnedScope(db, {
    workspaceId,
    conversationId,
    expectedSourceCount: conv.source_count,
    hasher,
  })
  if (scope.scopeStatus !== "valid") {
    throw new ConversationServiceError({
      status: 409,
      code: "conflict",
      title: "Pinned edition changed or missing",
      detail: "One or more pinned PDF editions changed, were superseded, or are unavailable. Start a new conversation with reselected sources.",
    })
  }
  const active = db
    .prepare("select id from conversation_turn where workspace_id = ? and conversation_id = ? and state in ('queued', 'running') limit 1")
    .get(workspaceId, conversationId) as { readonly id: string } | undefined
  if (active) {
    throw new ConversationServiceError({
      status: 409,
      code: "conflict",
      title: "Conversation turn already active",
      detail: "Wait for or stop the current active turn before sending another question.",
    })
  }
  if (retryOfTurnId !== undefined) {
    validateRetryTargetInDb(db, { workspaceId, userId, conversationId, retryOfTurnId })
  }
  const seqRow = db
    .prepare("select coalesce(max(seq), 0) + 1 as next_seq from conversation_turn where workspace_id = ? and conversation_id = ?")
    .get(workspaceId, conversationId) as { readonly next_seq: number }
  return { nextSeq: seqRow.next_seq }
}

function buildStartingReservation(params: {
  readonly principal: Principal
  readonly idGen: IdGen
  readonly jobId: Id<"job">
  readonly startingMicros: number
  readonly nowMs: number
  readonly nowIso: string
}): UsageReservation {
  const { principal, idGen, jobId, startingMicros, nowMs, nowIso } = params
  const owner = requireConversationOwner(principal)
  return {
    id: idGen.next("rsv"),
    workspaceId: owner.workspaceId,
    jobId,
    userId: owner.userId,
    apiKeyId: principal.kind === "apiKey" ? principal.keyId : null,
    task: "answer.plan",
    micros: startingMicros,
    createdAt: nowIso,
    expiresAt: new Date(nowMs + DEFAULT_RESERVATION_TTL_MS).toISOString(),
  }
}

export interface InsertQueuedTurnParams {
  readonly principal: Principal
  readonly idGen: IdGen
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly conversationId: string
  readonly nextSeq: number
  readonly question: string
  readonly includeSuspect: boolean
  readonly retryOfTurnId: string | undefined
  readonly requestId: string
  readonly source: AskJob["source"]
  readonly cap: ChatCapabilitiesView
  readonly startingMicros: number
  readonly turnLimitMicros: number | null
  readonly threadLimitMicros: number | null
  readonly now: Date
}

function reserveStartingTurnBudgetInDb(
  db: SqlDbLike,
  params: {
    readonly principal: Principal
    readonly idGen: IdGen
    readonly jobId: Id<"job">
    readonly conversationId: string
    readonly startingMicros: number
    readonly threadLimitMicros: number | null
    readonly now: Date
  },
): UsageReservation {
  const { principal, idGen, jobId, conversationId, startingMicros, threadLimitMicros, now } = params
  const nowIso = now.toISOString()
  const reservation = buildStartingReservation({ principal, idGen, jobId, startingMicros, nowMs: now.getTime(), nowIso })
  const reserved = reserveInSqlDb(db, {
    reservation,
    nowIso,
    ...(threadLimitMicros === null
      ? {}
      : { threadBudget: { limitMicros: threadLimitMicros, siblingJobIds: [], conversationId: conversationId as Id<"cnv"> } }),
  })
  if (!reserved.ok) {
    throw new ConversationServiceError({
      status: 429,
      code: "budget_exhausted",
      title: "Chat budget exhausted",
      detail: `Unable to reserve starting attempt budget (${reserved.reason}).`,
      ...(reserved.retryAfterSeconds ? { headers: { "Retry-After": String(reserved.retryAfterSeconds) } } : {}),
    })
  }
  return reservation
}

export function insertQueuedTurnInDb(db: SqlDbLike, params: InsertQueuedTurnParams): ConversationTurnView {
  const { principal, idGen, workspaceId, userId, conversationId, nextSeq, question, includeSuspect, retryOfTurnId } = params
  const { requestId, source, cap, startingMicros, turnLimitMicros, threadLimitMicros, now } = params
  const nowIso = now.toISOString()
  const askId = idGen.next("ask")
  const jobId = idGen.next("job")
  const turnId = idGen.next("trn")
  const payload: AskJob = { askId, includeSuspect, source, stream: false, conversationId: conversationId as Id<"cnv">, turnId }

  db.prepare(
    `insert into ask (workspace_id, id, created_by, principal_json, question, state, route_table_version, created_at)
     values (?, ?, ?, ?, ?, 'queued', ?, ?)`,
  ).run(workspaceId, askId, userId, serializePrincipalForAsk(principal), question, cap.proof.tableVersion, nowIso)
  db.prepare(
    `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, budget_micros, created_at, updated_at)
     values (?, ?, 'ask.run', 'queued', ?, 1, ?, ?, ?, ?, ?)`,
  ).run(workspaceId, jobId, nowIso, askId, JSON.stringify(payload), turnLimitMicros, nowIso, nowIso)

  const reservation = reserveStartingTurnBudgetInDb(db, {
    principal, idGen, jobId, conversationId, startingMicros, threadLimitMicros, now,
  })

  db.prepare(
    `insert into conversation_turn (
       workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id,
       retry_of_turn_id, starting_reservation_id, destination_fingerprint, route_table_version,
       turn_limit_micros, thread_limit_micros, created_at
     ) values (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workspaceId, turnId, conversationId, userId, nextSeq, question, askId, jobId,
    retryOfTurnId ?? null, reservation.id, cap.disclosure.destinationFingerprint, cap.proof.tableVersion,
    turnLimitMicros, threadLimitMicros, nowIso,
  )
  db.prepare("update conversation set updated_at = ? where workspace_id = ? and id = ?").run(nowIso, workspaceId, conversationId)
  appendConversationAudit(db, {
    idGen, principal, requestId, action: "conversation.turn.create", targetId: turnId, nowIso,
    details: { conversationId, turnId, askId, jobId },
  })
  const raw = db
    .prepare(
      `select ct.*, a.released_json, a.coverage_json from conversation_turn ct
       join ask a on a.workspace_id = ct.workspace_id and a.id = ct.ask_id
       where ct.workspace_id = ? and ct.id = ?`,
    )
    .get(workspaceId, turnId) as RawTurnRow
  return projectTurnRow(db, { workspaceId, row: raw, pinnedScope: EMPTY_STALE_PINNED_SCOPE })
}
