import type { ReleasedAnswer } from "../../domain/answer/release"
import type { Id } from "../../domain/ids"
import { inspectJobFenceInDb } from "../chat/dispatch-fence"
import type { ConversationDispatchRuntime, LeaseFence, StartTurnOutcome } from "../chat/dispatch-lifecycle"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import type { AskContext } from "./model"
import { recheckAnswerBeforeReleaseInDb } from "./release-recheck"
import { recordAskEvent } from "./run-plan"
import type { AskJob } from "./store"

export interface AskRunJobContext {
  workspaceId: Id<"ws">
  jobId: Id<"job">
  signal: AbortSignal
  lease?: LeaseFence
}

export type AskRunOutcome = { readonly status: "canceled" | "lease_lost" } | undefined

export function nonRetryableAskError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, retryable: false })
}

export function checkInactiveAskOutcome(
  writer: SqlWriterLike,
  params: { readonly job: AskRunJobContext; readonly nowIso: string; readonly hasConversation: boolean },
): AskRunOutcome {
  if (!params.hasConversation) return undefined
  const fence = writer.readOnly((db) => inspectJobFenceInDb(db, params.job, params.nowIso))
  return fence === "fenced" ? undefined : { status: fence }
}

export function startAskInDb(
  db: SqlDbLike,
  params: { readonly job: AskRunJobContext; readonly input: AskJob; readonly nowIso: string; readonly conversationDispatch?: ConversationDispatchRuntime },
): StartTurnOutcome {
  const { job, input, nowIso, conversationDispatch } = params
  if (conversationDispatch) {
    const turnStart = conversationDispatch.startTurnInTx(db, nowIso)
    if (turnStart.status !== "started") return turnStart
  }
  const changed = db
    .prepare("update ask set state='running' where workspace_id=? and id=? and state='queued'")
    .run(job.workspaceId, input.askId).changes
  if (changed === 0) return { status: "inactive" }
  recordAskEvent(db, job, { now: nowIso, stage: "ask.started", detail: { askId: input.askId } })
  return { status: "started" }
}

export function finishAskInDb(
  db: SqlDbLike,
  ctx: AskContext,
  result: { readonly answer: ReleasedAnswer; readonly now: string },
): AskRunOutcome | { readonly status: "failed"; readonly code: string; readonly message: string } {
  const { now } = result
  const answer = recheckAnswerBeforeReleaseInDb(db, ctx.workspaceId, result.answer)
  const state = answer.state === "answered" ? "completed" : answer.state
  const exhibitsJson = JSON.stringify(answer.exhibits ?? [])
  if (ctx.conversationDispatch && !ctx.conversationDispatch.finalizeTurnWithExhibitsInTx(db, { state, nowIso: now, exhibitsJson })) {
    const message = "Pinned conversation sources changed or became unavailable before release."
    const fence = ctx.conversationDispatch.reconcileFailedInTx(db, { nowIso: now, code: "scope_stale", message })
    return fence === "fenced" ? { status: "failed", code: "scope_stale", message } : { status: fence }
  }
  const changed = db
    .prepare(
      `update ask set state=?,released_json=?,coverage_json=?,finished_at=?
       where workspace_id=? and id=? and state='running'`,
    )
    .run(state, JSON.stringify(answer), JSON.stringify(answer.coverage), now, ctx.workspaceId, ctx.askId)
  if (!changed.changes) return undefined
  for (const s of answer.sentences) recordAskEvent(db, ctx, { now, stage: "ask.claim", detail: { sentenceId: s.id } })
  recordAskEvent(db, ctx, { now, stage: state === "abstained" ? "ask.abstained" : "ask.completed", detail: { state } })
  return undefined
}

export function markAskFailedInDb(
  db: SqlDbLike,
  params: { readonly ctx: AskContext; readonly job: AskRunJobContext; readonly err: unknown; readonly now: string },
): "lease_lost" | "canceled" | "failed" {
  const { ctx, job, err, now } = params
  const state = job.signal.aborted ? "canceled" : "failed"
  const message = err instanceof Error ? err.message : "Ask execution failed"
  if (ctx.conversationDispatch) {
    const code = state === "canceled" ? "canceled" : "execution_failed"
    const fence = ctx.conversationDispatch.reconcileFailedInTx(db, { state, nowIso: now, code, message })
    return fence === "fenced" ? "failed" : fence
  }
  const changed = db
    .prepare("update ask set state=?,finished_at=? where workspace_id=? and id=? and state='running'")
    .run(state, now, ctx.workspaceId, ctx.askId)
  if (changed.changes) recordAskEvent(db, ctx, { now, stage: "ask.failed", detail: { state } })
  return "failed"
}
