import type { Id } from "../ids"
import { PRIVACY_RANK, type PrivacyLevel } from "./privacy"
import {
  getRequiredCapabilitiesForTask,
  type CatalogModel,
  type ValidatedRuleRow,
  type ValidatedRuleTable,
} from "./rule-table"
import { isOptionalCapabilityTask, type Capability, type ChartKind, type Task } from "./tasks"

export interface RouteInputs {
  readonly imageCount?: number
  readonly approxInputTokens?: number
  readonly approxOutputTokens?: number
  readonly language?: string
  readonly audioSeconds?: number
  readonly chartKind?: ChartKind
  readonly requiredCapabilities?: readonly Capability[]
}

export interface RouteConstraints {
  readonly privacy: PrivacyLevel
  readonly maxCostUsd: number
  readonly maxLatencyMs?: number
  readonly region?: string
}

export interface RouteRequest {
  readonly workspaceId: Id<"ws">
  readonly task: Task
  readonly inputs: RouteInputs
  readonly constraints: RouteConstraints
  readonly jobId: Id<"job"> | null
}

export interface RouteDecision {
  readonly tableVersion: string
  readonly rowVersion: string
  readonly ruleId: string
  readonly task: Task
  readonly model: string
  readonly fallbacks: readonly string[]
  readonly provider: {
    readonly order: readonly string[]
    readonly allowFallbacks: boolean
    readonly dataCollection: "deny" | "allow"
    readonly zdr: boolean
    readonly local: boolean
  }
  readonly params: {
    readonly temperature: 0
    readonly seed?: number
    readonly maxOutputTokens: number
    readonly responseSchemaId?: string
    readonly voice?: string
    readonly responseFormat?: string
    readonly dimensions?: number
  }
  readonly costCeilingUsd: number
  readonly maxInputTokens?: number
  readonly promptSha256?: string
  readonly schemaSha256?: string
}

export type RouteErrorCode = "policy" | "capability_unavailable"

export class RouteError extends Error {
  readonly code: RouteErrorCode

  constructor(code: RouteErrorCode, message: string) {
    super(message)
    this.name = "RouteError"
    this.code = code
  }
}

function collectRequiredCapabilities(req: RouteRequest): readonly Capability[] {
  const caps = new Set<Capability>(getRequiredCapabilitiesForTask(req.task))
  if ((req.inputs.imageCount ?? 0) > 0) caps.add("vision")
  for (const cap of req.inputs.requiredCapabilities ?? []) caps.add(cap)
  return Array.from(caps)
}

function modelMatchesCapabilities(
  model: CatalogModel | undefined,
  requiredCaps: readonly Capability[],
  req: RouteRequest,
): boolean {
  if (!model) return false
  if (requiredCaps.some((cap) => !model.capabilities.includes(cap))) return false
  const totalTokens = (req.inputs.approxInputTokens ?? 0) + (req.inputs.approxOutputTokens ?? 0)
  return totalTokens <= model.contextLength
}

function rowMatchesWhen(row: ValidatedRuleRow, req: RouteRequest): boolean {
  const { when } = row
  const tooManyImages = when.maxImages !== undefined && (req.inputs.imageCount ?? 0) > when.maxImages
  const tooManyTokens = when.tokensBelow !== undefined && (req.inputs.approxInputTokens ?? 0) >= when.tokensBelow
  const wrongChart = Boolean(when.chartKind && req.inputs.chartKind && !when.chartKind.includes(req.inputs.chartKind))
  const wrongLang = Boolean(when.language && req.inputs.language && !when.language.includes(req.inputs.language))
  const lowPrivacy =
    when.privacyAtLeast !== undefined &&
    PRIVACY_RANK[req.constraints.privacy] < PRIVACY_RANK[when.privacyAtLeast]
  return !tooManyImages && !tooManyTokens && !wrongChart && !wrongLang && !lowPrivacy
}

function modelMatchesPrivacy(model: CatalogModel | undefined, privacy: PrivacyLevel): boolean {
  if (!model) return false
  if (privacy === "local_only") return model.local === true
  if (privacy === "zdr") return model.zdr
  return true
}

function rowMatchesPrivacy(
  row: ValidatedRuleRow,
  model: CatalogModel | undefined,
  privacy: PrivacyLevel,
): boolean {
  if (!modelMatchesPrivacy(model, privacy)) return false
  if (privacy === "local_only") return row.provider.local === true
  if (privacy === "zdr") return row.provider.zdr === true && row.provider.dataCollection === "deny"
  if (privacy === "no_train") return row.provider.dataCollection === "deny" || row.provider.local === true
  return true
}

function resolveMaxInputTokens(
  row: ValidatedRuleRow,
  primaryModel: CatalogModel | undefined,
): number | undefined {
  const whenMax = row.when.tokensBelow === undefined ? undefined : row.when.tokensBelow - 1
  const modelMax = primaryModel?.contextLength
  if (whenMax !== undefined && modelMax !== undefined) return Math.min(whenMax, modelMax)
  return whenMax ?? modelMax
}

function buildDecision(params: {
  readonly table: ValidatedRuleTable
  readonly row: ValidatedRuleRow
  readonly req: RouteRequest
  readonly requiredCaps: readonly Capability[]
}): RouteDecision {
  const { table, row, req, requiredCaps } = params
  const primaryModel = table.catalogById.get(row.model)
  const maxInputTokens = resolveMaxInputTokens(row, primaryModel)
  const privacy = req.constraints.privacy
  const isLocalRoute = privacy === "local_only" || row.provider.local === true
  const eligibleFallbacks = row.fallbacks.filter((fbId) => {
    const fbModel = table.catalogById.get(fbId)
    if (!modelMatchesCapabilities(fbModel, requiredCaps, req)) {
      return false
    }
    if (!modelMatchesPrivacy(fbModel, privacy)) {
      return false
    }
    if (isLocalRoute && fbModel?.local !== true) {
      return false
    }
    return true
  })

  return {
    tableVersion: table.tableVersion,
    rowVersion: row.rowVersion,
    ruleId: row.id,
    task: row.task,
    model: row.model,
    fallbacks: eligibleFallbacks,
    provider: {
      order: [...row.provider.order],
      allowFallbacks: isLocalRoute ? false : row.provider.allowFallbacks,
      dataCollection: privacy === "any" ? row.provider.dataCollection : "deny",
      zdr: privacy === "zdr" ? true : row.provider.zdr === true,
      local: isLocalRoute,
    },
    params: { ...row.params },
    costCeilingUsd: row.costCeilingUsd,
    ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
    ...(row.promptSha256 ? { promptSha256: row.promptSha256 } : {}),
    ...(row.schemaSha256 ? { schemaSha256: row.schemaSha256 } : {}),
  }
}

export function route(table: ValidatedRuleTable, req: RouteRequest): RouteDecision {
  const taskRows = table.rules.filter((r) => r.task === req.task)
  if (taskRows.length === 0) {
    const code: RouteErrorCode = isOptionalCapabilityTask(req.task) ? "capability_unavailable" : "policy"
    throw new RouteError(code, `No rule rows configured for task "${req.task}"`)
  }

  const requiredCaps = collectRequiredCapabilities(req)
  const maxCostUsd = req.constraints.maxCostUsd

  for (const row of taskRows) {
    const primaryModel = table.catalogById.get(row.model)
    if (!rowMatchesWhen(row, req) || !modelMatchesCapabilities(primaryModel, requiredCaps, req)) {
      continue
    }
    if (!rowMatchesPrivacy(row, primaryModel, req.constraints.privacy)) {
      continue
    }
    if (row.costCeilingUsd > maxCostUsd) {
      continue
    }
    return buildDecision({ table, row, req, requiredCaps })
  }

  throw new RouteError("policy", `No eligible route for task "${req.task}" under privacy="${req.constraints.privacy}"`)
}
