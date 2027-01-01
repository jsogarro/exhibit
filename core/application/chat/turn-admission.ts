import type { AppConfig } from "../../config/schema"
import type { Clock } from "../../domain/clock"
import type { Hasher, IdGen } from "../../domain/ids"
import type { AskJob, AskStorage } from "../ask/store"
import type { SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { Gateway } from "../ports/gateway"
import type { ChatCapabilitiesView, ChatService, DispatchGateCheck } from "./capability"
import { ConversationServiceError, type ConversationErrorCode } from "./errors"
import { insertQueuedTurnInDb, validateTurnPreconditionsInDb } from "./turn-admission-db"
import { requireConversationOwner, type ConversationTurnView } from "./turn-types"

export interface AppendTurnInput {
  readonly question: string
  readonly includeSuspect?: boolean
  readonly retryOfTurnId?: string
  readonly expectedDestinationFingerprint?: string
}

export interface TurnAdmissionDeps {
  readonly config: AppConfig
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
  readonly hasher: Hasher
  readonly gateway: Gateway
  readonly chat: ChatService
  readonly saveReplay: AskStorage["saveReplay"]
}

function gateFailureToError(gate: Extract<DispatchGateCheck, { readonly ok: false }>): ConversationServiceError {
  let status = 503
  let code: ConversationErrorCode = "capability_unavailable"
  if (gate.code === "budget_exhausted") {
    status = 429
    code = "budget_exhausted"
  } else if (gate.code === "destination_changed") {
    status = 409
    code = "conflict"
  }
  return new ConversationServiceError({ status, code, title: "Chat gate check failed", detail: gate.reason })
}

function verifyAdmissionRoutes(deps: TurnAdmissionDeps, principal: Principal, cap: ChatCapabilitiesView): void {
  const { workspaceId } = requireConversationOwner(principal)
  const baseReq = {
    workspaceId,
    inputs: {},
    constraints: { privacy: deps.config.CS_PRIVACY_LEVEL, maxCostUsd: Number.MAX_VALUE },
    jobId: null,
  }
  for (const task of ["answer.plan", "answer.write"] as const) {
    const decision = deps.gateway.route({ ...baseReq, task })
    const gate = deps.chat.verifyDispatchGate(principal, {
      task,
      decision,
      expectedDestinationFingerprint: cap.disclosure.destinationFingerprint,
    })
    if (!gate.ok) throw gateFailureToError(gate)
  }
}

function assertCapabilityAndRouteGates(
  deps: TurnAdmissionDeps,
  principal: Principal,
  expectedDestinationFingerprint: string | undefined,
): { readonly cap: ChatCapabilitiesView; readonly startingMicros: number } {
  const cap = deps.chat.getCapabilities(principal)
  if (!cap.ready) {
    const isBudget = cap.state === "budget_exhausted"
    throw new ConversationServiceError({
      status: isBudget ? 429 : 503,
      code: isBudget ? "budget_exhausted" : "capability_unavailable",
      title: isBudget ? "Chat budget exhausted" : "Chat unavailable",
      detail: cap.reason,
    })
  }
  if (
    expectedDestinationFingerprint !== undefined &&
    cap.disclosure.destinationFingerprint !== expectedDestinationFingerprint
  ) {
    throw new ConversationServiceError({
      status: 409,
      code: "conflict",
      title: "Chat destination changed",
      detail: "Model destination changed since disclosure; refresh capabilities and confirm before sending.",
    })
  }
  verifyAdmissionRoutes(deps, principal, cap)
  return { cap, startingMicros: cap.limits.minAttemptMicros ?? 0 }
}

export async function appendConversationTurn(
  deps: TurnAdmissionDeps,
  params: {
    readonly principal: Principal
    readonly conversationId: string
    readonly input: AppendTurnInput
    readonly requestId: string
    readonly source: AskJob["source"]
  },
): Promise<ConversationTurnView> {
  const { principal, conversationId, input, requestId, source } = params
  const { workspaceId, userId } = requireConversationOwner(principal)
  const { cap, startingMicros } = assertCapabilityAndRouteGates(deps, principal, input.expectedDestinationFingerprint)
  const turnLimitMicros = cap.limits.billable ? cap.limits.turnLimitMicros : null
  const threadLimitMicros = cap.limits.billable ? cap.limits.threadLimitMicros : null

  return deps.writer.write(async (db) => {
    const { nextSeq } = validateTurnPreconditionsInDb(db, {
      workspaceId,
      userId,
      conversationId,
      retryOfTurnId: input.retryOfTurnId,
      hasher: deps.hasher,
    })
    const body = insertQueuedTurnInDb(db, {
      principal,
      idGen: deps.idGen,
      workspaceId,
      userId,
      conversationId,
      nextSeq,
      question: input.question,
      includeSuspect: input.includeSuspect ?? false,
      retryOfTurnId: input.retryOfTurnId,
      requestId,
      source,
      cap,
      startingMicros,
      turnLimitMicros,
      threadLimitMicros,
      now: deps.clock.now(),
    })
    await deps.saveReplay(db, toWorkspaceScope(principal, requestId), { status: 202, body })
    return body
  })
}
