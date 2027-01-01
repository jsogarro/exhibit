import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import type { AppConfig } from "../../config/schema"
import { isLoopbackBaseUrl } from "../../domain/ai/privacy"
import { verifyAuthenticGateProof } from "../../domain/ai/proof"
import type { RouteDecision } from "../../domain/ai/route"
import type { ValidatedRuleTable } from "../../domain/ai/rule-table"
import type { Hasher } from "../../domain/ids"
import type { ChatCapabilitiesView, ChatReadinessState } from "./capability"
import { usdCostToMicrosCeil, usdLimitToMicrosFloor } from "./limits"

export type DispatchGateCheck =
  | { readonly ok: true; readonly attemptMicros: number; readonly destinationFingerprint: string }
  | { readonly ok: false; readonly code: ChatReadinessState | "destination_changed"; readonly reason: string }

export interface DispatchGateBindings {
  readonly configDir: string
  readonly planSchemaSha: string
  readonly writeSchemaSha: string
  readonly chatWriteSchemaSha: string
}

export type ApprovedWriteSchemaMode = "chat" | "legacy"

export function readPromptSha(configDir: string, filename: string, hasher: Hasher): string | undefined {
  const full = path.join(configDir, "prompts", filename)
  return existsSync(full) ? hasher.sha256(readFileSync(full, "utf8")) : undefined
}

function verifyWriteProofForSchema(params: {
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly bindings: DispatchGateBindings
  readonly row: ValidatedRuleTable["rules"][number]
  readonly expectedSchemaSha: string
  readonly expectedModel?: string
}) {
  const { ruleTable, hasher, bindings, row, expectedSchemaSha, expectedModel } = params
  return verifyAuthenticGateProof({
    row,
    summary: ruleTable.gateSummariesByRuleId?.get(row.id),
    tableVersion: ruleTable.tableVersion,
    expectedPromptSha256: readPromptSha(bindings.configDir, "answer-write.md", hasher),
    expectedSchemaSha256: expectedSchemaSha,
    expectedModel,
  })
}

export function resolveApprovedWriteSchemaForDecision(params: {
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly bindings: DispatchGateBindings
  readonly decision: RouteDecision
}): ApprovedWriteSchemaMode | null {
  const { ruleTable, hasher, bindings, decision } = params
  if (decision.tableVersion !== ruleTable.tableVersion) return null
  const row = ruleTable.rules.find((r) => r.id === decision.ruleId && r.task === "answer.write")
  if (!row) return null
  if (verifyWriteProofForSchema({ ruleTable, hasher, bindings, row, expectedSchemaSha: bindings.chatWriteSchemaSha }).ok) {
    return "chat"
  }
  if (verifyWriteProofForSchema({ ruleTable, hasher, bindings, row, expectedSchemaSha: bindings.writeSchemaSha }).ok) {
    return "legacy"
  }
  return null
}

function checkWriteDecisionProof(params: {
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly bindings: DispatchGateBindings
  readonly row: ValidatedRuleTable["rules"][number]
  readonly schemaSha?: string
  readonly expectedModel: string
}): DispatchGateCheck | null {
  const { ruleTable, hasher, bindings, row, schemaSha, expectedModel } = params
  if (schemaSha !== undefined && schemaSha !== bindings.chatWriteSchemaSha) {
    return {
      ok: false,
      code: "missing_proof",
      reason: "Dispatched answer.write schema does not match approved ChatAnswerDraftSchema.",
    }
  }
  const chatProof = verifyWriteProofForSchema({
    ruleTable,
    hasher,
    bindings,
    row,
    expectedSchemaSha: bindings.chatWriteSchemaSha,
    expectedModel,
  })
  return chatProof.ok ? null : { ok: false, code: "missing_proof", reason: chatProof.reason }
}

function checkDecisionProof(params: {
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly bindings: DispatchGateBindings
  readonly task: "answer.plan" | "answer.write"
  readonly decision: RouteDecision
  readonly actualModel?: string
  readonly schemaSha?: string
}): DispatchGateCheck | null {
  const { ruleTable, hasher, bindings, task, decision, actualModel, schemaSha } = params
  if (decision.tableVersion !== ruleTable.tableVersion) {
    return { ok: false, code: "missing_proof", reason: "Selected route table version does not match active table." }
  }
  const row = ruleTable.rules.find((r) => r.id === decision.ruleId && r.task === task)
  if (!row) {
    return { ok: false, code: "unavailable", reason: `Selected rule "${decision.ruleId}" is unavailable.` }
  }
  const effectiveModel = actualModel ?? decision.model
  if (decision.model !== row.model || effectiveModel !== row.model) {
    return {
      ok: false,
      code: "missing_proof",
      reason: `Actual model "${effectiveModel}" lacks exact gate proof for rule "${row.id}" (proved model "${row.model}").`,
    }
  }
  if (task === "answer.write") {
    return checkWriteDecisionProof({ ruleTable, hasher, bindings, row, schemaSha, expectedModel: effectiveModel })
  }
  if (schemaSha !== undefined && schemaSha !== bindings.planSchemaSha) {
    return { ok: false, code: "missing_proof", reason: "Dispatched answer.plan schema does not match approved PlanSchema." }
  }
  const proof = verifyAuthenticGateProof({
    row,
    summary: ruleTable.gateSummariesByRuleId?.get(row.id),
    tableVersion: ruleTable.tableVersion,
    expectedPromptSha256: readPromptSha(bindings.configDir, "answer-plan.md", hasher),
    expectedSchemaSha256: bindings.planSchemaSha,
    expectedModel: effectiveModel,
  })
  return proof.ok ? null : { ok: false, code: "missing_proof", reason: proof.reason }
}

function checkDecisionTransport(
  config: AppConfig,
  decision: RouteDecision,
): DispatchGateCheck | null {
  const loopback = isLoopbackBaseUrl(config.CS_MODEL_BASE_URL)
  if ((config.CS_PRIVACY_LEVEL === "local_only" || decision.provider.local) && !loopback) {
    return { ok: false, code: "blocked_privacy", reason: "Local-only Chat routing requires a loopback CS_MODEL_BASE_URL." }
  }
  if (config.CS_PRIVACY_LEVEL === "local_only" && !decision.provider.local) {
    return { ok: false, code: "blocked_privacy", reason: "Active local_only privacy policy blocks remote Chat routes." }
  }
  if (!decision.provider.local && !loopback && !config.OPENROUTER_API_KEY?.trim()) {
    return { ok: false, code: "missing_key", reason: "OPENROUTER_API_KEY is required for the remote Chat route." }
  }
  return null
}

function checkDecisionBudget(config: AppConfig, attemptMicros: number): DispatchGateCheck | null {
  if (attemptMicros === 0) return null
  const turnCap = config.CS_CHAT_MAX_USD_PER_TURN === undefined ? null : usdLimitToMicrosFloor(config.CS_CHAT_MAX_USD_PER_TURN)
  const threadCap = config.CS_CHAT_MAX_USD_PER_THREAD === undefined ? null : usdLimitToMicrosFloor(config.CS_CHAT_MAX_USD_PER_THREAD)
  if (turnCap === null || threadCap === null) {
    return { ok: false, code: "budget_unconfigured", reason: "Finite Chat USD caps must be configured for billable routes." }
  }
  if (Math.min(turnCap, threadCap) < attemptMicros) {
    return { ok: false, code: "budget_exhausted", reason: "Selected route ceiling exceeds configured Chat spend cap." }
  }
  return null
}

export function verifyPairProofs(params: {
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly decisions: { readonly plan: RouteDecision; readonly write: RouteDecision }
  readonly bindings: DispatchGateBindings
}): { readonly planVerified: boolean; readonly writeVerified: boolean; readonly tableVersion: string } {
  const { ruleTable, hasher, decisions, bindings } = params
  const planRow = ruleTable.rules.find((r) => r.id === decisions.plan.ruleId)
  const planVerified =
    planRow !== undefined &&
    verifyAuthenticGateProof({
      row: planRow,
      summary: ruleTable.gateSummariesByRuleId?.get(planRow.id),
      tableVersion: ruleTable.tableVersion,
      expectedPromptSha256: readPromptSha(bindings.configDir, "answer-plan.md", hasher),
      expectedSchemaSha256: bindings.planSchemaSha,
    }).ok
  const writeVerified =
    resolveApprovedWriteSchemaForDecision({ ruleTable, hasher, bindings, decision: decisions.write }) === "chat"
  return {
    planVerified,
    writeVerified,
    tableVersion: ruleTable.tableVersion,
  }
}

export function evaluateDispatchGate(params: {
  readonly config: AppConfig
  readonly ruleTable: ValidatedRuleTable
  readonly hasher: Hasher
  readonly bindings: DispatchGateBindings
  readonly capability: ChatCapabilitiesView
  readonly task: "answer.plan" | "answer.write"
  readonly decision: RouteDecision
  readonly actualModel?: string
  readonly schemaSha?: string
  readonly expectedDestinationFingerprint?: string
}): DispatchGateCheck {
  const { capability, expectedDestinationFingerprint, config, decision } = params
  if (!capability.ready) return { ok: false, code: capability.state, reason: capability.reason }
  if (
    expectedDestinationFingerprint !== undefined &&
    capability.disclosure.destinationFingerprint !== expectedDestinationFingerprint
  ) {
    return { ok: false, code: "destination_changed", reason: "Chat route destination changed since turn admission." }
  }
  const proofErr = checkDecisionProof(params)
  if (proofErr) return proofErr
  const transportErr = checkDecisionTransport(config, decision)
  if (transportErr) return transportErr
  const attemptMicros = usdCostToMicrosCeil(decision.costCeilingUsd)
  if (attemptMicros === null) {
    return { ok: false, code: "budget_exhausted", reason: "Selected route cost ceiling overflows safe spend bounds." }
  }
  const budgetErr = checkDecisionBudget(config, attemptMicros)
  if (budgetErr) return budgetErr
  return { ok: true, attemptMicros, destinationFingerprint: capability.disclosure.destinationFingerprint }
}
