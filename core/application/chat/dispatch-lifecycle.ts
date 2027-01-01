import type { RouteDecision } from "../../domain/ai/route"
import type { BoundedConversationContext } from "../../domain/chat/context"
import type { Clock } from "../../domain/clock"
import type { Hasher, Id, IdGen } from "../../domain/ids"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import {
  GatewayError,
  type DispatchOutcomeKind,
  type ReserveResult,
  type UsageMeter,
  type UsageReservation,
} from "../ports/gateway"
import { quarantineDispatchReservationInDb, type QuarantineDispatchOutcome } from "../usage/quarantine-sql"
import type { ChatService } from "./capability"
import { loadAuthorizedTurnContext } from "./context"
import { attributeHeldReservationToDispatchInDb } from "./hold-check"
import {
  failTurnInTxHelper,
  inspectJobFenceInDb,
  loadPinnedScopeLabelsInDb,
  loadValidTurnAndScopeInDb,
  reconcileFencedFailureInTxHelper,
  startTurnInTxHelper,
  sumSettledAskCostInDb,
  tryClaimStartingReservationInDb,
  type ConversationDispatchContext,
  type JobFenceState,
  type LeaseFence,
  type StartTurnOutcome,
} from "./dispatch-db"

export type { ConversationDispatchContext, JobFenceState, LeaseFence, StartTurnOutcome }

export interface ConversationDispatchDeps {
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
  readonly hasher: Hasher
  readonly meter: UsageMeter
  readonly chat: ChatService
}

export interface ConversationDispatchRuntime {
  readonly conversationId: Id<"cnv">
  readonly checkScopeAndFence: () => ReadonlySet<string>
  readonly loadBoundedContext: (includeSuspect: boolean) => BoundedConversationContext
  readonly loadPinnedScopeLabels: () => readonly string[]
  readonly resolveApprovedWriteSchema: (decision: RouteDecision) => "chat" | "legacy" | null
  readonly inspectFenceInTx: (db: SqlDbLike, nowIso: string) => JobFenceState
  readonly startTurnInTx: (db: SqlDbLike, nowIso: string) => StartTurnOutcome
  readonly reserveFirstOrNext: (task: "answer.plan" | "answer.write", estimateMicros: number) => Promise<ReserveResult>
  readonly onBeforeDispatch: (info: { readonly reservation: UsageReservation; readonly decision: RouteDecision; readonly model?: string; readonly attemptNo: number; readonly schemaSha?: string }) => Promise<void>
  readonly onDispatchOutcome: (info: { readonly reservation: UsageReservation; readonly outcome: DispatchOutcomeKind }) => Promise<void>
  readonly finalizeTurnInTx: (db: SqlDbLike, state: string, nowIso: string) => boolean
  readonly finalizeTurnWithExhibitsInTx: (db: SqlDbLike, params: { readonly state: string; readonly nowIso: string; readonly exhibitsJson: string }) => boolean
  readonly reconcileFailedInTx: (db: SqlDbLike, params: { readonly state?: "failed" | "canceled"; readonly nowIso: string; readonly code: string; readonly message: string }) => JobFenceState
  readonly failTurnInTx: (db: SqlDbLike, params: { readonly state: "failed" | "canceled"; readonly nowIso: string; readonly code: string; readonly message: string }) => boolean
}

interface RuntimeState {
  startingConsumed: boolean
  cachedThreadLimit: number | null | undefined
}

async function reserveFirstOrNextAttempt(
  deps: ConversationDispatchDeps,
  ctx: ConversationDispatchContext,
  params: { readonly state: RuntimeState; readonly task: "answer.plan" | "answer.write"; readonly estimateMicros: number },
): Promise<ReserveResult> {
  const { state, task, estimateMicros } = params
  if (!state.startingConsumed && task === "answer.plan") {
    state.startingConsumed = true
    const claimed = await deps.writer.write((db) => {
      const now = deps.clock.now()
      const nowIso = now.toISOString()
      const valid = loadValidTurnAndScopeInDb(db, { ctx, hasher: deps.hasher, allowedStates: ["running"], nowIso })
      if (!valid) throw new GatewayError("canceled", "Conversation lease or scope invalidated before reservation.")
      state.cachedThreadLimit = valid.turn.thread_limit_micros
      if (!valid.turn.starting_reservation_id) return null
      return tryClaimStartingReservationInDb(db, {
        ctx,
        startingReservationId: valid.turn.starting_reservation_id,
        estimateMicros,
        nowMs: now.getTime(),
        nowIso,
      })
    })
    if (claimed) return { ok: true, reservation: claimed }
  }
  const stillValid = deps.writer.readOnly((db) => {
    const valid = loadValidTurnAndScopeInDb(db, {
      ctx,
      hasher: deps.hasher,
      allowedStates: ["running"],
      nowIso: deps.clock.now().toISOString(),
    })
    if (valid) state.cachedThreadLimit = valid.turn.thread_limit_micros
    return valid !== null
  })
  if (!stillValid) throw new GatewayError("canceled", "Conversation lease or scope invalidated before attempt.")
  const threadLimit = state.cachedThreadLimit
  return deps.meter.reserve(
    ctx.principal,
    ctx.jobId,
    task,
    estimateMicros,
    threadLimit === null || threadLimit === undefined
      ? undefined
      : { threadBudget: { limitMicros: threadLimit, siblingJobIds: [], conversationId: ctx.conversationId } },
  )
}

function resolveOutcomeDispatchState(
  outcome: DispatchOutcomeKind,
  quarantine: QuarantineDispatchOutcome | null,
): string {
  if (!quarantine) return outcome
  return quarantine.status === "already_settled" ? "settled" : "quarantined"
}

async function recordBeforeDispatch(
  deps: ConversationDispatchDeps,
  ctx: ConversationDispatchContext,
  info: { readonly reservation: UsageReservation; readonly decision: RouteDecision; readonly model?: string; readonly attemptNo: number; readonly schemaSha?: string },
): Promise<void> {
  const { reservation, decision, model, attemptNo, schemaSha } = info
  const task = decision.task as "answer.plan" | "answer.write"
  await deps.writer.write((db) => {
    const now = deps.clock.now()
    const nowIso = now.toISOString()
    const valid = loadValidTurnAndScopeInDb(db, { ctx, hasher: deps.hasher, allowedStates: ["running"], nowIso })
    if (!valid) throw new GatewayError("canceled", "Conversation lease, access, or pinned scope invalidated before dispatch.")
    const gate = deps.chat.verifyDispatchGate(ctx.principal, {
      task, decision, actualModel: model ?? decision.model, schemaSha,
      expectedDestinationFingerprint: valid.turn.destination_fingerprint,
      heldReservation: { id: reservation.id, jobId: ctx.jobId, task }, db, now,
    })
    if (!gate.ok) throw new GatewayError("policy", gate.reason, { fallbackReason: "policy" })
    const reservedMicros = attributeHeldReservationToDispatchInDb(db, {
      workspaceId: ctx.workspaceId, reservationId: reservation.id, now, nowIso,
    })
    if (reservedMicros === null) throw new GatewayError("policy", "Held reservation could not be attributed to the dispatch window.", { fallbackReason: "policy" })
    db.prepare(
      `insert into conversation_dispatch (
         workspace_id, id, conversation_id, turn_id, ask_id, job_id, reservation_id,
         task, attempt_no, reserved_micros, state, started_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', ?)`,
    ).run(
      ctx.workspaceId, deps.idGen.next("dsp"), ctx.conversationId, ctx.turnId, ctx.askId, ctx.jobId,
      reservation.id, task, attemptNo, reservedMicros, nowIso,
    )
  })
}

async function recordDispatchOutcome(
  deps: ConversationDispatchDeps,
  ctx: ConversationDispatchContext,
  info: { readonly reservation: UsageReservation; readonly outcome: DispatchOutcomeKind },
): Promise<void> {
  const { reservation, outcome } = info
  const nowIso = deps.clock.now().toISOString()
  await deps.writer.write((db) => {
    const q = outcome === "unknown"
      ? quarantineDispatchReservationInDb(db, {
          workspaceId: ctx.workspaceId, conversationId: ctx.conversationId, jobId: ctx.jobId,
          reservationId: reservation.id, fallbackMicros: reservation.micros, nowIso,
        })
      : null
    const nextState = resolveOutcomeDispatchState(outcome, q)
    const updated = db
      .prepare("update conversation_dispatch set state = ?, finished_at = ? where workspace_id = ? and reservation_id = ? and state = 'dispatched'")
      .run(nextState, nowIso, ctx.workspaceId, reservation.id).changes
    if (q?.status === "quarantined" && q.inserted && updated > 0) {
      db.prepare(
        `update conversation_turn
         set quarantined_micros = quarantined_micros + ?, reconciliation_state = 'quarantined',
             error_code = coalesce(error_code, 'unknown_dispatch_outcome'),
             error_message = coalesce(error_message, 'Dispatch outcome unknown; quarantined for reconciliation.')
         where workspace_id = ? and id = ?`,
      ).run(q.micros, ctx.workspaceId, ctx.turnId)
    }
    const settled = sumSettledAskCostInDb(db, ctx.workspaceId, ctx.askId)
    db.prepare("update conversation_turn set settled_cost_micros = ? where workspace_id = ? and id = ?").run(
      settled, ctx.workspaceId, ctx.turnId,
    )
  })
}

function finalizeTurnInTxHelper(
  db: SqlDbLike,
  deps: ConversationDispatchDeps,
  params: { readonly ctx: ConversationDispatchContext; readonly state: string; readonly nowIso: string; readonly exhibitsJson?: string },
): boolean {
  const { ctx, state, nowIso, exhibitsJson } = params
  if (!loadValidTurnAndScopeInDb(db, { ctx, hasher: deps.hasher, allowedStates: ["running"], nowIso })) return false
  const settled = sumSettledAskCostInDb(db, ctx.workspaceId, ctx.askId)
  db.prepare(
    `update usage_reservation set state = 'released'
     where workspace_id = ? and job_id = ? and state = 'held'
       and not exists (
         select 1 from conversation_dispatch cd
         where cd.workspace_id = usage_reservation.workspace_id and cd.reservation_id = usage_reservation.id and cd.state = 'dispatched'
       )`,
  ).run(ctx.workspaceId, ctx.jobId)
  return (
    db
      .prepare(
        "update conversation_turn set state = ?, settled_cost_micros = ?, exhibits_json = ?, finished_at = ? where workspace_id = ? and id = ? and state = 'running'",
      )
      .run(state, settled, exhibitsJson ?? "[]", nowIso, ctx.workspaceId, ctx.turnId).changes > 0
  )
}

export function createConversationDispatchRuntime(
  deps: ConversationDispatchDeps,
  ctx: ConversationDispatchContext,
): ConversationDispatchRuntime {
  const state: RuntimeState = { startingConsumed: false, cachedThreadLimit: undefined }

  return {
    conversationId: ctx.conversationId,
    checkScopeAndFence() {
      const checked = deps.writer.readOnly((db) =>
        loadValidTurnAndScopeInDb(db, {
          ctx,
          hasher: deps.hasher,
          allowedStates: ["queued", "running"],
          nowIso: deps.clock.now().toISOString(),
        }),
      )
      if (!checked) {
        throw new GatewayError("canceled", "Conversation turn is no longer active, authorized, or pinned to valid editions.")
      }
      state.cachedThreadLimit = checked.turn.thread_limit_micros
      return checked.allowedVersionIds
    },
    loadBoundedContext: (includeSuspect) =>
      loadAuthorizedTurnContext(deps.writer, {
        ctx,
        hasher: deps.hasher,
        nowIso: deps.clock.now().toISOString(),
        includeSuspect,
      }),
    loadPinnedScopeLabels: () =>
      deps.writer.readOnly((db) => loadPinnedScopeLabelsInDb(db, ctx.workspaceId, ctx.conversationId)),
    resolveApprovedWriteSchema: (decision) => deps.chat.resolveApprovedWriteSchema(decision),
    inspectFenceInTx: (db, nowIso) => inspectJobFenceInDb(db, ctx, nowIso),
    startTurnInTx: (db, nowIso) => startTurnInTxHelper(db, { ctx, hasher: deps.hasher, nowIso }),
    reserveFirstOrNext: (task, estimateMicros) => reserveFirstOrNextAttempt(deps, ctx, { state, task, estimateMicros }),
    onBeforeDispatch: (info) => recordBeforeDispatch(deps, ctx, info),
    onDispatchOutcome: (info) => recordDispatchOutcome(deps, ctx, info),
    finalizeTurnInTx: (db, turnState, nowIso) => finalizeTurnInTxHelper(db, deps, { ctx, state: turnState, nowIso }),
    finalizeTurnWithExhibitsInTx: (db, params) => finalizeTurnInTxHelper(db, deps, { ctx, ...params }),
    reconcileFailedInTx: (db, params) => reconcileFencedFailureInTxHelper(db, ctx, params),
    failTurnInTx: (db, params) => failTurnInTxHelper(db, ctx, params),
  }
}
