import * as path from "node:path"

import { z } from "zod"

import type { AppConfig } from "../../config/schema"
import { canonicalizeJcs } from "../../domain/ai/jcs"
import { isLoopbackBaseUrl, type PrivacyLevel } from "../../domain/ai/privacy"
import { route, RouteError, type RouteDecision } from "../../domain/ai/route"
import type { ValidatedRuleTable } from "../../domain/ai/rule-table"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../domain/answer/draft.schema"
import { PlanSchema } from "../../domain/answer/plan.schema"
import type { Clock } from "../../domain/clock"
import type { Hasher, Id } from "../../domain/ids"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import {
  evaluateDispatchGate,
  resolveApprovedWriteSchemaForDecision,
  verifyPairProofs,
  type ApprovedWriteSchemaMode,
  type DispatchGateBindings,
  type DispatchGateCheck,
} from "./dispatch-gate"
import { resolveDispatchCapsOverride, type DispatchHeldReservationInput } from "./hold-check"
import { evaluateChatLimits, readRemainingCaps, type ChatLimitsView, type RemainingCaps } from "./limits"

export type { DispatchGateCheck }

export type ChatReadinessState =
  | "ready"
  | "unavailable"
  | "half_configured"
  | "blocked_privacy"
  | "missing_proof"
  | "missing_key"
  | "budget_unconfigured"
  | "budget_exhausted"

export type ChatRouteLocality = "local" | "remote" | "none"

export interface ChatCapabilitiesView {
  readonly ready: boolean
  readonly state: ChatReadinessState
  readonly reason: string
  readonly routeLocality: ChatRouteLocality
  readonly proof: { readonly planVerified: boolean; readonly writeVerified: boolean; readonly tableVersion: string }
  readonly disclosure: {
    readonly destinationKind: ChatRouteLocality; readonly destinationOrigin: string | null; readonly destinationFingerprint: string
    readonly privacyLevel: PrivacyLevel
    readonly sends: readonly ("question" | "bounded_context" | "permitted_evidence_text_and_metadata")[]
    readonly staysLocal: readonly ("source_pdfs" | "page_images" | "crops")[]
    readonly summary: string
  }
  readonly limits: ChatLimitsView
  readonly caps: { readonly maxModelCalls: number; readonly maxRetrievalRounds: number; readonly maxRetries: number; readonly timeoutMs: number }
}

export interface ChatServiceDeps {
  readonly config: AppConfig
  readonly ruleTable: ValidatedRuleTable
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly hasher: Hasher
}

export interface ChatService {
  readonly getCapabilities: (principal: Principal) => ChatCapabilitiesView
  readonly resolveApprovedWriteSchema: (decision: RouteDecision) => ApprovedWriteSchemaMode | null
  readonly verifyDispatchGate: (
    principal: Principal,
    input: {
      readonly task: "answer.plan" | "answer.write"
      readonly decision: RouteDecision
      readonly actualModel?: string
      readonly schemaSha?: string
      readonly expectedDestinationFingerprint?: string
      readonly heldReservation?: DispatchHeldReservationInput
      readonly db?: SqlDbLike
      readonly now?: Date
    },
  ) => DispatchGateCheck
}

const TASK_PLAN = "answer.plan" as const
const TASK_WRITE = "answer.write" as const
const SENDS_LIST = ["question", "bounded_context", "permitted_evidence_text_and_metadata"] as const
const STAYS_LOCAL_LIST = ["source_pdfs", "page_images", "crops"] as const

interface RouteResolution {
  readonly plan: RouteDecision | null
  readonly write: RouteDecision | null
  readonly locality: ChatRouteLocality
  readonly blocked?: { readonly state: ChatReadinessState; readonly reason: string }
}

function tryRoute(
  table: ValidatedRuleTable,
  workspaceId: Id<"ws">,
  opts: { readonly task: "answer.plan" | "answer.write"; readonly privacy: PrivacyLevel },
): RouteDecision | null {
  try {
    return route(table, {
      workspaceId,
      task: opts.task,
      inputs: {},
      constraints: { privacy: opts.privacy, maxCostUsd: Number.MAX_VALUE },
      jobId: null,
    })
  } catch (err) {
    if (err instanceof RouteError) return null
    throw err
  }
}

function safeOrigin(baseUrl: string): string | null {
  return URL.canParse(baseUrl) ? new URL(baseUrl).origin : null
}

function buildDisclosure(params: {
  readonly kind: ChatRouteLocality
  readonly origin: string | null
  readonly privacyLevel: PrivacyLevel
  readonly plan: RouteDecision | null
  readonly write: RouteDecision | null
  readonly hasher: Hasher
}): ChatCapabilitiesView["disclosure"] {
  const { kind, origin, privacyLevel, plan, write, hasher } = params
  const destinationFingerprint = hasher.sha256(
    canonicalizeJcs({
      destinationKind: kind,
      destinationOrigin: origin,
      privacyLevel,
      planModel: plan?.model ?? null,
      planProviders: plan?.provider.order ?? [],
      writeModel: write?.model ?? null,
      writeProviders: write?.provider.order ?? [],
    }),
  )
  let summary = "Chat is currently unavailable. Local keyword Search remains available on this machine."
  if (kind === "remote" && origin) {
    summary = `Sends your question, bounded context, and permitted evidence text and metadata to ${origin} under privacy policy ${privacyLevel}. Source PDFs, page images, and crops stay on this machine.`
  } else if (kind === "local" && origin) {
    summary = `Runs locally at ${origin}. Questions, context, evidence, source PDFs, page images, and crops stay on this machine.`
  }
  return {
    destinationKind: kind,
    destinationOrigin: origin,
    destinationFingerprint,
    privacyLevel,
    sends: SENDS_LIST,
    staysLocal: STAYS_LOCAL_LIST,
    summary,
  }
}

function resolveBlockedRoute(deps: ChatServiceDeps, workspaceId: Id<"ws">): RouteResolution {
  const planAny = tryRoute(deps.ruleTable, workspaceId, { task: TASK_PLAN, privacy: "any" })
  const writeAny = tryRoute(deps.ruleTable, workspaceId, { task: TASK_WRITE, privacy: "any" })
  const isPrivacy = Boolean(planAny && writeAny)
  return {
    plan: null,
    write: null,
    locality: "none",
    blocked: isPrivacy
      ? { state: "blocked_privacy", reason: `Active privacy policy (${deps.config.CS_PRIVACY_LEVEL}) blocks the configured Chat routes.` }
      : { state: "half_configured", reason: "Configured Chat routes do not satisfy required model capabilities." },
  }
}

function resolveRouteState(deps: ChatServiceDeps, workspaceId: Id<"ws">): RouteResolution {
  const hasPlan = deps.ruleTable.rules.some((r) => r.task === TASK_PLAN)
  const hasWrite = deps.ruleTable.rules.some((r) => r.task === TASK_WRITE)
  if (!hasPlan && !hasWrite) {
    return { plan: null, write: null, locality: "none", blocked: { state: "unavailable", reason: "Chat routes are not enabled in the active route table. Use local Search instead." } }
  }
  if (!hasPlan || !hasWrite) {
    return { plan: null, write: null, locality: "none", blocked: { state: "half_configured", reason: "Both answer.plan and answer.write routes must be configured before Chat can run." } }
  }
  const plan = tryRoute(deps.ruleTable, workspaceId, { task: TASK_PLAN, privacy: deps.config.CS_PRIVACY_LEVEL })
  const write = tryRoute(deps.ruleTable, workspaceId, { task: TASK_WRITE, privacy: deps.config.CS_PRIVACY_LEVEL })
  if (!plan || !write) return resolveBlockedRoute(deps, workspaceId)
  const isLocal = plan.provider.local && write.provider.local
  const needsLoopback = deps.config.CS_PRIVACY_LEVEL === "local_only" || isLocal
  if (needsLoopback && !isLoopbackBaseUrl(deps.config.CS_MODEL_BASE_URL)) {
    return { plan, write, locality: "none", blocked: { state: "blocked_privacy", reason: "Local-only Chat routing requires CS_MODEL_BASE_URL to target a loopback endpoint." } }
  }
  return { plan, write, locality: isLocal ? "local" : "remote" }
}

const emptyLimits = (remaining: RemainingCaps): ChatLimitsView => ({
  billable: false, turnLimitMicros: null, threadLimitMicros: null, estimatedMaxTurnMicros: null,
  minAttemptMicros: null, remainingWorkspaceMicros: remaining.workspace, remainingPrincipalMicros: remaining.principal,
})

function selectActiveState(params: {
  readonly deps: ChatServiceDeps
  readonly locality: ChatRouteLocality
  readonly proof: ChatCapabilitiesView["proof"]
  readonly blockedBudget?: { readonly state: ChatReadinessState; readonly reason: string }
}): { readonly ready: boolean; readonly state: ChatReadinessState; readonly reason: string } {
  const { deps, locality, proof, blockedBudget } = params
  if (!proof.planVerified || !proof.writeVerified) {
    return { ready: false, state: "missing_proof", reason: "Authentic verified gate proofs are required for both answer.plan and answer.write before Chat can run." }
  }
  const needsKey = locality === "remote" && !isLoopbackBaseUrl(deps.config.CS_MODEL_BASE_URL) && !deps.config.OPENROUTER_API_KEY?.trim()
  if (needsKey) {
    return { ready: false, state: "missing_key", reason: "OPENROUTER_API_KEY is required for the configured remote Chat route." }
  }
  if (blockedBudget) return { ready: false, ...blockedBudget }
  const reason = locality === "local" ? "Chat is ready on the configured local model endpoint." : "Chat is ready with verified routes and finite spend limits."
  return { ready: true, state: "ready", reason }
}

function computeCapabilities(
  deps: ChatServiceDeps,
  bindings: DispatchGateBindings,
  params: { readonly principal: Principal; readonly override?: { readonly remaining: RemainingCaps; readonly requiredAttemptMicros?: number } },
): ChatCapabilitiesView {
  const { principal, override } = params
  const { workspaceId } = toWorkspaceScope(principal, "chat-capabilities")
  const caps = {
    maxModelCalls: deps.config.CS_ASK_MAX_MODEL_CALLS,
    maxRetrievalRounds: deps.config.CS_ASK_MAX_RETRIEVAL_ROUNDS,
    maxRetries: deps.config.CS_ASK_MAX_RETRIES,
    timeoutMs: deps.config.CS_ASK_TIMEOUT_MS,
  }
  const routeState = resolveRouteState(deps, workspaceId)
  const origin = routeState.locality === "none" ? null : safeOrigin(deps.config.CS_MODEL_BASE_URL)
  const disclosure = buildDisclosure({ kind: routeState.locality, origin, privacyLevel: deps.config.CS_PRIVACY_LEVEL, plan: routeState.plan, write: routeState.write, hasher: deps.hasher })
  const remaining = override?.remaining ?? readRemainingCaps(deps.writer, principal, deps.clock.now())

  if (routeState.blocked || !routeState.plan || !routeState.write) {
    const blocked = routeState.blocked ?? { state: "unavailable" as const, reason: "Chat is unavailable." }
    return {
      ready: false, state: blocked.state, reason: blocked.reason, routeLocality: "none",
      proof: { planVerified: false, writeVerified: false, tableVersion: deps.ruleTable.tableVersion },
      disclosure, limits: emptyLimits(remaining), caps,
    }
  }
  const decisions = { plan: routeState.plan, write: routeState.write, requiredAttemptMicros: override?.requiredAttemptMicros }
  const proof = verifyPairProofs({ ruleTable: deps.ruleTable, hasher: deps.hasher, decisions, bindings })
  const budget = evaluateChatLimits(deps.config, decisions, remaining)
  const verdict = selectActiveState({ deps, locality: routeState.locality, proof, blockedBudget: budget.blocked })
  return { ...verdict, routeLocality: routeState.locality, proof, disclosure, limits: budget.limits, caps }
}

export function createChatService(deps: ChatServiceDeps): ChatService {
  const bindings: DispatchGateBindings = {
    configDir: deps.config.CS_CONFIG_DIR ?? path.join(process.cwd(), "config"),
    planSchemaSha: deps.hasher.sha256(JSON.stringify(z.toJSONSchema(PlanSchema))),
    writeSchemaSha: deps.hasher.sha256(JSON.stringify(z.toJSONSchema(AnswerDraftSchema))),
    chatWriteSchemaSha: deps.hasher.sha256(JSON.stringify(z.toJSONSchema(ChatAnswerDraftSchema))),
  }
  const getCapabilities = (principal: Principal) => computeCapabilities(deps, bindings, { principal })
  return {
    resolveApprovedWriteSchema: (decision: RouteDecision) =>
      resolveApprovedWriteSchemaForDecision({ ruleTable: deps.ruleTable, hasher: deps.hasher, bindings, decision }),
    getCapabilities,
    verifyDispatchGate: (principal: Principal, input: Parameters<ChatService["verifyDispatchGate"]>[1]) => {
      const now = input.now ?? deps.clock.now()
      const capOverride = resolveDispatchCapsOverride(deps.writer, { principal, now, ...input })
      if (!capOverride.ok) return capOverride.check
      const capability = computeCapabilities(deps, bindings, { principal, override: capOverride.override })
      return evaluateDispatchGate({ config: deps.config, ruleTable: deps.ruleTable, hasher: deps.hasher, bindings, capability, ...input })
    },
  }
}
