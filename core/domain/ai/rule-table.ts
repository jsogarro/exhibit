import { z } from "zod"

import type { Hasher } from "../ids"
import { computeRowVersion, computeTableVersion } from "./jcs"
import { PrivacyLevelSchema } from "./privacy"
import { parseStageMap, type StageMap } from "./stage-map"
import { CapabilitySchema, ChartKindSchema, isGatedTask, TaskSchema, type Capability, type Task } from "./tasks"

const SHA256_RE = /^[0-9a-f]{64}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const FORBIDDEN_ROW_KEYS = ["error_abs", "errorAbs", "calib_count", "calibCount", "calibChartCount"] as const

export const CatalogModelSchema = z.object({
  id: z.string().min(1), providers: z.array(z.string().min(1)).min(1),
  capabilities: z.array(CapabilitySchema), contextLength: z.number().int().positive(),
  zdr: z.boolean(), local: z.boolean().optional(), dims: z.number().int().positive().optional(),
}).strict()
export type CatalogModel = z.infer<typeof CatalogModelSchema>

export const ModelCatalogSchema = z.object({ date: z.string().regex(DATE_RE), models: z.array(CatalogModelSchema).min(1) }).strict()
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>

export const ModelPriceSchema = z.object({
  inputPerMTokUsd: z.number().nonnegative(), outputPerMTokUsd: z.number().nonnegative(),
  perCallUsd: z.number().nonnegative().optional(), perSecondUsd: z.number().nonnegative().optional(),
}).strict()
export type ModelPrice = z.infer<typeof ModelPriceSchema>

export const PriceTableSchema = z.object({ date: z.string().regex(DATE_RE), models: z.record(z.string().min(1), ModelPriceSchema) }).strict()
export type PriceTable = z.infer<typeof PriceTableSchema>

export const ShapeErrorBoundSchema = z.object({ errorAbs: z.number().nonnegative(), calibCount: z.number().int().nonnegative() }).strict()
export type ShapeErrorBound = z.infer<typeof ShapeErrorBoundSchema>

export const RunSummarySchema = z.object({
  schemaVersion: z.literal("cs.eval.run/1"), runId: z.string().min(1), gateId: z.string().min(1),
  task: TaskSchema, model: z.string().min(1), provider: z.string().min(1),
  tableVersion: z.string().regex(SHA256_RE), promptSha256: z.string().regex(SHA256_RE), schemaSha256: z.string().regex(SHA256_RE),
  result: z.enum(["pass", "fail"]), metrics: z.record(z.string(), z.number()),
  errorAbsByShape: z.record(z.string(), ShapeErrorBoundSchema).optional(), createdAt: z.string().min(1),
  replayOf: z.string().min(1).optional(),
}).strict()
export type RunSummary = z.infer<typeof RunSummarySchema>

export const RuleRowSchema = z.object({
  id: z.string().min(1), task: TaskSchema,
  when: z.object({
    capabilities: z.array(CapabilitySchema).optional(), privacyAtLeast: PrivacyLevelSchema.optional(),
    maxImages: z.number().int().nonnegative().optional(), tokensBelow: z.number().int().positive().optional(),
    chartKind: z.array(ChartKindSchema).optional(), language: z.array(z.string().min(1)).optional(),
  }).strict(),
  model: z.string().min(1), fallbacks: z.array(z.string().min(1)),
  provider: z.object({
    order: z.array(z.string().min(1)).min(1), allowFallbacks: z.boolean(),
    dataCollection: z.enum(["deny", "allow"]), zdr: z.boolean().optional(), local: z.boolean().optional(),
  }).strict(),
  params: z.object({
    temperature: z.literal(0), seed: z.number().int().optional(), maxOutputTokens: z.number().int().positive(),
    responseSchemaId: z.string().min(1).optional(), voice: z.string().min(1).optional(), responseFormat: z.string().min(1).optional(),
    dimensions: z.number().int().positive().optional(),
  }).strict(),
  costCeilingUsd: z.number().nonnegative(), validated: z.literal(false).optional(),
  promptSha256: z.string().regex(SHA256_RE).optional(), schemaSha256: z.string().regex(SHA256_RE).optional(),
  gate: z.object({ id: z.string().min(1), run: z.string().min(1), result: z.enum(["pass", "fail"]) }).strict().optional(),
  measure: z.boolean().optional(),
}).strict()
export type RuleRow = z.infer<typeof RuleRowSchema>

export const RawRuleTableSchema = z.object({
  schemaVersion: z.literal("cs.routes/1"), date: z.string().regex(DATE_RE),
  catalogFile: z.string().min(1).optional(), pricesFile: z.string().min(1).optional(),
  candidate: z.boolean().optional(), measure: z.boolean().optional(),
  rules: z.array(z.record(z.string(), z.unknown())),
}).strict()

export interface ValidatedRuleRow extends RuleRow {
  readonly rowVersion: string
  readonly errorAbsByShape?: Readonly<Record<string, ShapeErrorBound>>
}

export interface ValidatedRuleTable {
  readonly schemaVersion: "cs.routes/1"; readonly date: string; readonly tableVersion: string
  readonly candidate: boolean; readonly measure: boolean; readonly rules: readonly ValidatedRuleRow[]
  readonly catalogById: ReadonlyMap<string, CatalogModel>; readonly pricesById: ReadonlyMap<string, ModelPrice>; readonly stageMap: StageMap
  readonly gateSummariesByRuleId?: ReadonlyMap<string, RunSummary>
}

export class RuleTableValidationError extends Error {
  readonly code = "invalid_rule_table"
  constructor(message: string) { super(message); this.name = "RuleTableValidationError" }
}

export type RuleTableLoadMode = "runtime" | "eval-harness"

export interface ValidateRuleTableInput {
  readonly rawTable: unknown; readonly catalog: unknown; readonly prices: unknown; readonly stageMap: unknown
  readonly runSummaries: Readonly<Record<string, unknown>>; readonly hasher: Hasher; readonly mode?: RuleTableLoadMode
}

function isAutoModelId(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase()
  return lower === "auto" || lower.endsWith("/auto") || lower.includes(":auto")
}

function assertCleanRawRow(raw: Readonly<Record<string, unknown>>, mode: RuleTableLoadMode): void {
  if ("models" in raw) throw new RuleTableValidationError("Rule row must not declare an unordered models list")
  const badKey = FORBIDDEN_ROW_KEYS.find((k) => k in raw)
  if (badKey) throw new RuleTableValidationError(`Rule row must not carry "${badKey}" (read from eval run summary)`)
  if (mode === "runtime" && raw.measure !== undefined) throw new RuleTableValidationError("Shipped rule row must not carry measure flag")
}

function assertSummaryMatchesRow(row: RuleRow, summary: RunSummary): void {
  const checks: readonly [boolean, string][] = [
    [summary.result === "pass", "did not pass"],
    [summary.gateId === row.gate?.id, `gateId mismatch`],
    [summary.task === row.task, `task mismatch`],
    [summary.model === row.model, `model mismatch`],
    [summary.provider === row.provider.order[0], `provider mismatch`],
    [!row.promptSha256 || summary.promptSha256 === row.promptSha256, `promptSha256 mismatch`],
    [!row.schemaSha256 || summary.schemaSha256 === row.schemaSha256, `schemaSha256 mismatch`],
  ]
  const failed = checks.find(([ok]) => !ok)
  if (failed) throw new RuleTableValidationError(`Run summary "${summary.runId}" ${failed[1]} for row "${row.id}"`)
}

function validateGatedAdmission(row: RuleRow, runSummaries: Readonly<Record<string, unknown>>): RunSummary {
  if (!row.gate) throw new RuleTableValidationError(`Gated task "${row.task}" row "${row.id}" is missing gate record`)
  if (row.gate.result !== "pass") throw new RuleTableValidationError(`Gated row "${row.id}" has non-pass gate result`)
  const rawSummary = runSummaries[row.gate.run]
  if (rawSummary === undefined) throw new RuleTableValidationError(`Gated row "${row.id}" references missing run summary "${row.gate.run}"`)
  const parsed = RunSummarySchema.safeParse(rawSummary)
  if (!parsed.success) throw new RuleTableValidationError(`Run summary "${row.gate.run}" failed schema validation: ${parsed.error.message}`)
  assertSummaryMatchesRow(row, parsed.data)
  return parsed.data
}

function validateModelRefs(row: RuleRow, catalogById: ReadonlyMap<string, CatalogModel>): void {
  for (const modelId of [row.model, ...row.fallbacks]) {
    if (isAutoModelId(modelId)) throw new RuleTableValidationError(`Rule row "${row.id}" uses forbidden auto router "${modelId}"`)
    if (!catalogById.has(modelId)) throw new RuleTableValidationError(`Rule row "${row.id}" model "${modelId}" missing from dated catalog`)
  }
}

function validateSingleRow(
  rawRow: Readonly<Record<string, unknown>>,
  ctx: { readonly mode: RuleTableLoadMode; readonly candidate: boolean; readonly seenIds: Set<string>; readonly stageMap: StageMap; readonly catalogById: ReadonlyMap<string, CatalogModel>; readonly runSummaries: Readonly<Record<string, unknown>>; readonly hasher: Hasher; readonly gateSummariesByRuleId: Map<string, RunSummary> },
): ValidatedRuleRow {
  assertCleanRawRow(rawRow, ctx.mode)
  const parsedRow = RuleRowSchema.safeParse(rawRow)
  if (!parsedRow.success) throw new RuleTableValidationError(`Invalid rule row: ${parsedRow.error.message}`)
  const row = parsedRow.data
  if (ctx.seenIds.has(row.id)) throw new RuleTableValidationError(`Duplicate rule row id "${row.id}"`)
  ctx.seenIds.add(row.id)
  if (!(row.task in ctx.stageMap)) throw new RuleTableValidationError(`Task "${row.task}" is missing from stage map`)
  validateModelRefs(row, ctx.catalogById)

  let errorAbsByShape: Readonly<Record<string, ShapeErrorBound>> | undefined
  if (isGatedTask(row.task)) {
    if (ctx.mode === "runtime" || !ctx.candidate) {
      const summary = validateGatedAdmission(row, ctx.runSummaries)
      ctx.gateSummariesByRuleId.set(row.id, summary)
      errorAbsByShape = summary.errorAbsByShape
    }
  } else if (row.validated !== false) {
    throw new RuleTableValidationError(`Ungated task "${row.task}" row "${row.id}" must carry validated: false`)
  }
  return { ...row, rowVersion: computeRowVersion(row, ctx.hasher), ...(errorAbsByShape ? { errorAbsByShape } : {}) }
}

function parseSupportInputs(input: ValidateRuleTableInput): {
  readonly stageMap: StageMap; readonly catalogById: ReadonlyMap<string, CatalogModel>; readonly pricesById: ReadonlyMap<string, ModelPrice>
} {
  let stageMap: StageMap
  try {
    stageMap = parseStageMap(input.stageMap)
  } catch (err) {
    throw new RuleTableValidationError(`Invalid stage map: ${err instanceof Error ? err.message : String(err)}`)
  }
  const cat = ModelCatalogSchema.safeParse(input.catalog)
  if (!cat.success) throw new RuleTableValidationError(`Invalid model catalog: ${cat.error.message}`)
  const pr = PriceTableSchema.safeParse(input.prices)
  if (!pr.success) throw new RuleTableValidationError(`Invalid price table: ${pr.error.message}`)
  return {
    stageMap,
    catalogById: new Map<string, CatalogModel>(cat.data.models.map((m) => [m.id, m])),
    pricesById: new Map<string, ModelPrice>(Object.entries(pr.data.models)),
  }
}

export function validateRuleTable(input: ValidateRuleTableInput): ValidatedRuleTable {
  const mode = input.mode ?? "runtime"
  const rawParsed = RawRuleTableSchema.safeParse(input.rawTable)
  if (!rawParsed.success) throw new RuleTableValidationError(`Invalid rule table structure: ${rawParsed.error.message}`)
  const table = rawParsed.data
  if (mode === "runtime" && table.candidate === true) throw new RuleTableValidationError("Candidate rule table cannot be loaded in runtime mode")
  if (mode === "runtime" && table.measure !== undefined) throw new RuleTableValidationError("Rule table with measure flag cannot be loaded in runtime mode")

  const { stageMap, catalogById, pricesById } = parseSupportInputs(input)
  const seenIds = new Set<string>()
  const gateSummariesByRuleId = new Map<string, RunSummary>()
  const validatedRows = table.rules.map((rawRow) =>
    validateSingleRow(rawRow, { mode, candidate: table.candidate === true, seenIds, stageMap, catalogById, runSummaries: input.runSummaries, hasher: input.hasher, gateSummariesByRuleId }),
  )
  return {
    schemaVersion: table.schemaVersion, date: table.date,
    tableVersion: computeTableVersion(validatedRows, input.hasher),
    candidate: table.candidate === true, measure: table.measure === true,
    rules: validatedRows, catalogById, pricesById, stageMap, gateSummariesByRuleId,
  }
}

export function getRequiredCapabilitiesForTask(task: Task): readonly Capability[] {
  if (task === "embed.text" || task === "embed.image") return ["embeddings"]
  if (task === "rerank") return ["rerank"]
  if (task === "stt") return ["stt"]
  if (task === "tts") return ["tts"]
  return []
}
