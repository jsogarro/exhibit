import type { AppConfig } from "../../config/schema"
import type { RouteDecision } from "../../domain/ai/route"
import type { Id } from "../../domain/ids"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import { utcPeriodBounds, type UsageLimitMode, type UsageLimitPeriod, type UsageLimitScope } from "../usage/caps"
import { sumQuarantinedWindowSpendInDb } from "../usage/quarantine-sql"

export interface ChatLimitsView {
  readonly billable: boolean
  readonly turnLimitMicros: number | null
  readonly threadLimitMicros: number | null
  readonly estimatedMaxTurnMicros: number | null
  readonly minAttemptMicros: number | null
  readonly remainingWorkspaceMicros: number | null
  readonly remainingPrincipalMicros: number | null
}

export interface RemainingCaps {
  readonly workspace: number | null
  readonly principal: number | null
}

interface LimitRow {
  readonly scope: UsageLimitScope
  readonly scope_id: string
  readonly period: UsageLimitPeriod
  readonly limit_micros: number
  readonly mode: UsageLimitMode
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

function divideDecimalBig(rawDigits: string, negShift: number, mode: "floor" | "ceil"): bigint {
  if (negShift > rawDigits.length + 30) return mode === "ceil" ? 1n : 0n
  const divisor = 10n ** BigInt(negShift)
  const digitsBig = BigInt(rawDigits)
  const quotient = digitsBig / divisor
  return mode === "ceil" && digitsBig % divisor > 0n ? quotient + 1n : quotient
}

function scaleUsdToMicros(usd: number, mode: "floor" | "ceil"): number | null {
  if (!Number.isFinite(usd) || usd < 0 || (mode === "floor" && usd === 0)) return null
  if (usd === 0) return 0
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(usd.toString())
  if (!match) return null
  const fracPart = match[2] ?? ""
  const exp = match[3] ? Number(match[3]) : 0
  if (!Number.isSafeInteger(exp)) return null
  const rawDigits = `${match[1]}${fracPart}`.replace(/^0+/, "")
  if (rawDigits.length === 0) return 0
  const shift = exp - fracPart.length + 6
  if (shift > 30) return null
  const micros = shift >= 0 ? BigInt(rawDigits) * 10n ** BigInt(shift) : divideDecimalBig(rawDigits, -shift, mode)
  return micros <= MAX_SAFE_BIGINT ? Number(micros) : null
}

export function usdLimitToMicrosFloor(usd: number): number | null {
  return scaleUsdToMicros(usd, "floor")
}

export function usdCostToMicrosCeil(usd: number): number | null {
  return scaleUsdToMicros(usd, "ceil")
}

function principalTargetIds(principal: Principal): { readonly userId: string | null; readonly apiKeyId: string | null } {
  if (principal.kind === "user") return { userId: principal.userId, apiKeyId: null }
  if (principal.kind === "apiKey") return { userId: principal.userId, apiKeyId: principal.keyId }
  if (principal.kind === "system") return { userId: principal.actAs.userId, apiKeyId: null }
  return { userId: null, apiKeyId: null }
}

function sumWindowSpend(
  db: SqlDbLike,
  query: {
    readonly workspaceId: Id<"ws">
    readonly row: LimitRow
    readonly startIso: string
    readonly endIso: string
    readonly nowIso: string
    readonly excludeReservationId?: string
  },
): number {
  const { workspaceId, row, startIso, endIso, nowIso, excludeReservationId } = query
  const q = sumQuarantinedWindowSpendInDb(db, {
    workspaceId,
    scope: row.scope,
    scopeId: row.scope_id,
    startIso,
    endIso,
  })
  const exclClause = excludeReservationId ? " and id <> ?" : ""
  const exclArgs = excludeReservationId ? [excludeReservationId] : []
  if (row.scope === "workspace") {
    const s = (db.prepare("select coalesce(sum(cost_micros),0) as s from usage_ledger where workspace_id=? and created_at>=? and created_at<?").get(workspaceId, startIso, endIso) as { s: number }).s
    const h = (db.prepare(`select coalesce(sum(micros),0) as h from usage_reservation where workspace_id=? and state='held' and expires_at>? and created_at>=? and created_at<?${exclClause}`).get(workspaceId, nowIso, startIso, endIso, ...exclArgs) as { h: number }).h
    return s + h + q
  }
  const col = row.scope === "api_key" ? "api_key_id" : "user_id"
  const s = (db.prepare(`select coalesce(sum(cost_micros),0) as s from usage_ledger where workspace_id=? and ${col}=? and created_at>=? and created_at<?`).get(workspaceId, row.scope_id, startIso, endIso) as { s: number }).s
  const h = (db.prepare(`select coalesce(sum(micros),0) as h from usage_reservation where workspace_id=? and ${col}=? and state='held' and expires_at>? and created_at>=? and created_at<?${exclClause}`).get(workspaceId, row.scope_id, nowIso, startIso, endIso, ...exclArgs) as { h: number }).h
  return s + h + q
}

function minNullable(current: number | null, next: number): number {
  return current === null ? next : Math.min(current, next)
}

function matchLimitScope(
  row: LimitRow,
  ids: { readonly workspaceId: Id<"ws">; readonly userId: string | null; readonly apiKeyId: string | null },
): "workspace" | "principal" | null {
  if (row.scope === "workspace" && row.scope_id === ids.workspaceId) return "workspace"
  if (row.scope === "user" && ids.userId !== null && row.scope_id === ids.userId) return "principal"
  if (row.scope === "api_key" && ids.apiKeyId !== null && row.scope_id === ids.apiKeyId) return "principal"
  return null
}

export function readRemainingCapsInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly ids: { readonly userId: string | null; readonly apiKeyId: string | null }
    readonly now: Date
    readonly nowIso: string
    readonly excludeReservationId?: string
  },
): RemainingCaps {
  const { workspaceId, ids, now, nowIso, excludeReservationId } = params
  const scopeIds = { workspaceId, ...ids }
  const rows = db
    .prepare("select scope, scope_id, period, limit_micros, mode from usage_limit where workspace_id = ? and mode = 'block'")
    .all(workspaceId) as LimitRow[]
  let workspace: number | null = null
  let principalCap: number | null = null
  for (const row of rows) {
    const bucket = matchLimitScope(row, scopeIds)
    if (!bucket) continue
    const { startIso, endIso } = utcPeriodBounds(now, row.period)
    const used = sumWindowSpend(db, { workspaceId, row, startIso, endIso, nowIso, excludeReservationId })
    const rem = Math.max(0, row.limit_micros - used)
    if (bucket === "workspace") workspace = minNullable(workspace, rem)
    else principalCap = minNullable(principalCap, rem)
  }
  return { workspace, principal: principalCap }
}

export function readRemainingCaps(writer: SqlWriterLike, principal: Principal, now: Date): RemainingCaps {
  const { workspaceId } = toWorkspaceScope(principal, "chat-cap")
  const nowIso = now.toISOString()
  const ids = principalTargetIds(principal)
  return writer.readOnly((db) => readRemainingCapsInDb(db, { workspaceId, ids, now, nowIso }))
}

export function resolveEffectiveTurnLimitMicros(
  turnUsd: number | undefined,
  threadUsd: number | undefined,
): number | null {
  if (turnUsd === undefined) return null
  const turnMicros = usdLimitToMicrosFloor(turnUsd)
  if (turnMicros === null) return null
  if (threadUsd === undefined) return turnMicros
  const threadMicros = usdLimitToMicrosFloor(threadUsd)
  return threadMicros === null ? null : Math.min(turnMicros, threadMicros)
}

function safeMultiplyMicros(value: number, factor: number): number | null {
  const product = BigInt(value) * BigInt(factor)
  return product <= MAX_SAFE_BIGINT ? Number(product) : null
}

function checkBillableBlock(params: {
  readonly requiredMicros: number | null
  readonly writeMicros: number | null
  readonly estimatedMaxTurnMicros: number | null
  readonly turnLimitMicros: number | null
  readonly threadLimitMicros: number | null
  readonly remaining: RemainingCaps
}): { readonly state: "budget_unconfigured" | "budget_exhausted"; readonly reason: string } | undefined {
  const { requiredMicros, writeMicros, estimatedMaxTurnMicros, turnLimitMicros, threadLimitMicros, remaining } = params
  if (requiredMicros === null || writeMicros === null || estimatedMaxTurnMicros === null) {
    return { state: "budget_exhausted", reason: "Configured route cost ceiling exceeds safe integer spend bounds." }
  }
  if (turnLimitMicros === null || threadLimitMicros === null) {
    return {
      state: "budget_unconfigured",
      reason: "Configure finite CS_CHAT_MAX_USD_PER_TURN and CS_CHAT_MAX_USD_PER_THREAD limits before sending billable Chat requests.",
    }
  }
  const exhausted =
    turnLimitMicros <= 0 ||
    threadLimitMicros <= 0 ||
    turnLimitMicros < requiredMicros ||
    threadLimitMicros < requiredMicros ||
    (remaining.workspace !== null && remaining.workspace < requiredMicros) ||
    (remaining.principal !== null && remaining.principal < requiredMicros)
  return exhausted
    ? { state: "budget_exhausted", reason: "Remaining Chat or workspace spend budget is below the minimum attempt cost." }
    : undefined
}

export function evaluateChatLimits(
  config: AppConfig,
  decisions: { readonly plan: RouteDecision; readonly write: RouteDecision; readonly requiredAttemptMicros?: number },
  remaining: RemainingCaps,
): { readonly limits: ChatLimitsView; readonly blocked?: { readonly state: "budget_unconfigured" | "budget_exhausted"; readonly reason: string } } {
  const planMicros = usdCostToMicrosCeil(decisions.plan.costCeilingUsd)
  const writeMicros = usdCostToMicrosCeil(decisions.write.costCeilingUsd)
  const maxCeilingMicros = planMicros === null || writeMicros === null ? null : Math.max(planMicros, writeMicros)
  const billable = decisions.plan.costCeilingUsd > 0 || decisions.write.costCeilingUsd > 0
  const estimatedMaxTurnMicros =
    maxCeilingMicros === null ? null : safeMultiplyMicros(maxCeilingMicros, config.CS_ASK_MAX_MODEL_CALLS)
  const threadLimitMicros =
    config.CS_CHAT_MAX_USD_PER_THREAD === undefined ? null : usdLimitToMicrosFloor(config.CS_CHAT_MAX_USD_PER_THREAD)
  const turnLimitMicros = resolveEffectiveTurnLimitMicros(
    config.CS_CHAT_MAX_USD_PER_TURN,
    config.CS_CHAT_MAX_USD_PER_THREAD,
  )
  const limits: ChatLimitsView = {
    billable,
    turnLimitMicros,
    threadLimitMicros,
    estimatedMaxTurnMicros,
    minAttemptMicros: planMicros,
    remainingWorkspaceMicros: remaining.workspace,
    remainingPrincipalMicros: remaining.principal,
  }
  if (!billable) return { limits }
  const blocked = checkBillableBlock({
    requiredMicros: decisions.requiredAttemptMicros ?? planMicros,
    writeMicros,
    estimatedMaxTurnMicros,
    turnLimitMicros,
    threadLimitMicros,
    remaining,
  })
  return blocked ? { limits, blocked } : { limits }
}
