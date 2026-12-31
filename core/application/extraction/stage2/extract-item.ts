
import type { PrivacyLevel } from "../../../domain/ai/privacy"
import type { ShapeErrorBound } from "../../../domain/ai/rule-table"
import type { RouteDecision, RouteRequest } from "../../../domain/ai/route"
import type { ChartKind, Task } from "../../../domain/ai/tasks"
import type { CanonicalChart, CanonicalItem, CanonicalProvenance, CanonicalWarning } from "../../../domain/canonical/page.schema"
import type { ChartShape } from "../../../domain/charts/inputs"
import { confidenceFromChecks } from "../../../domain/extraction/charts/confidence"
import { runPathI, type PathIOutcome, type RedrawNullReason } from "../../../domain/extraction/charts/path-i"
import { chartFromPathV, type PathVRead } from "../../../domain/extraction/charts/path-v"
import { chartFromModelInput } from "../../../domain/extraction/charts/provenance"
import { validateChart } from "../../../domain/extraction/validators"
import type { Id } from "../../../domain/ids"
import { extractChatTextAndFinish } from "../../extraction-cache/stage1-model"
import { GatewayError, type Gateway, type UsageReservation } from "../../ports/gateway"
import type { PdfProcessor } from "../../ports/pdf"
import { HelperEnvelopeSchema, imagePayload, SecondReadJsonSchema, tableHeaderPayload } from "./payloads"
import type { PathVReader, TableExtractor } from "./ports"
import type { Stage2Prompts } from "./prompts"
import { chartEntryFor, type ChartSelectionEntry, type ExtractionSelection } from "./selection"

export const STAGE1_PENDING_METHOD = "stage1-vlm"
export const STAGE2_POLICY_METHOD = "stage2-policy"
const MAX_RESIDUAL_PX = 2

export class Stage2BudgetExceededError extends Error {
  readonly code = "budget_exceeded"
}

export interface Stage2ItemContext {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly pdfPath: string
  readonly signal: AbortSignal
  // Throws Stage2BudgetExceededError when the job budget cannot cover the call.
  readonly reserve: (task: Task, estimateMicros: number) => Promise<UsageReservation>
  readonly loadCrop: (sha256: string) => Promise<Uint8Array | null>
}

export interface Stage2ExtractorDeps {
  readonly selection: ExtractionSelection
  readonly prompts: Stage2Prompts
  readonly gateway: Gateway
  readonly privacyLevel: PrivacyLevel
  readonly tables: TableExtractor
  readonly pathV: PathVReader
  readonly pdf: Pick<PdfProcessor, "extractPageWordBoxes">
  readonly nextSeriesId: () => Id<"ser">
  readonly minCalibCharts: number
  // error_abs per method and shape from the run summary the route row's gate names (D113).
  readonly errorBounds?: (ruleId: string) => Readonly<Record<string, ShapeErrorBound>> | undefined
}

const CHART_KIND: Partial<Record<ChartShape, ChartKind>> = { line: "line", bar: "bar", stacked_bar: "stacked", scatter: "scatter", pie: "pie" }

function parseJsonText(raw: unknown): unknown {
  const text = extractChatTextAndFinish(raw).text
  if (text === undefined) return null
  try {
    return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""))
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

function warning(item: CanonicalItem, reason: string, message: string): CanonicalWarning {
  return { pageNo: item.pageNo, ordinal: item.ordinal, reason, message }
}

function badge(chart: CanonicalChart): CanonicalItem["provenanceBadge"] {
  const statuses = new Set(chart.series.flatMap((s) => s.observations.map((o) => o.status)))
  if (statuses.size === 0) return null
  if (statuses.size > 1) return "mixed"
  return ({ labelled: "all_labelled", interpolated: "all_interpolated", unresolved: "unresolved" } as const)[[...statuses][0]]
}

class PolicyStop extends Error {}

interface Env {
  readonly deps: Stage2ExtractorDeps
  readonly ctx: Stage2ItemContext
}

type Done = (patch: Partial<CanonicalItem>, warnings?: readonly CanonicalWarning[]) => CanonicalItem
type VectorRead = Extract<PathVRead, { ok: true }>
type PathIOk = Extract<PathIOutcome, { ok: true }>


function route(env: Env, task: Task, inputs: RouteRequest["inputs"]): { req: RouteRequest; decision: RouteDecision } {
  const { ctx, deps } = env
  const req: RouteRequest = { workspaceId: ctx.workspaceId, jobId: ctx.jobId, task, inputs, constraints: { privacy: deps.privacyLevel, maxCostUsd: 1 } }
  try {
    return { req, decision: deps.gateway.route(req) }
  } catch (err) {
    throw new PolicyStop(err instanceof Error ? err.message : String(err))
  }
}

async function call(env: Env, r: { req: RouteRequest; decision: RouteDecision }, payload: Parameters<Gateway["call"]>[1]): Promise<{ value: unknown; prov: CanonicalProvenance }> {
  const { ctx, deps } = env
  const reservation = await ctx.reserve(r.req.task, Math.max(1_000, Math.round(r.decision.costCeilingUsd * 1_000_000)))
  const res = await deps.gateway.call(r.req, payload, parseJsonText, { signal: ctx.signal, reservation, source: "job", requestId: ctx.jobId })
  return {
    value: res.value,
    prov: { method: "vlm", callId: res.record.id, ruleId: r.decision.ruleId, modelActual: res.record.modelActual ?? r.decision.model, modelRequested: r.decision.model, promptSha: payload.kind === "chat" ? payload.promptSha : undefined },
  }
}

const loadItemCrop = (env: Env, item: CanonicalItem): Promise<Uint8Array | null> => (item.cropSha256 ? env.ctx.loadCrop(item.cropSha256) : Promise.resolve(null))


async function extractTable(env: Env, item: CanonicalItem): Promise<CanonicalItem> {
  const r = route(env, "extract.table.cells", { approxInputTokens: 2_000, approxOutputTokens: 500, requiredCapabilities: ["json_schema"] })
  let prov: CanonicalProvenance | null = null
  const res = await env.deps.tables.extract({
    pdfPath: env.ctx.pdfPath, pageNo: item.pageNo, bbox: item.bbox, caption: item.caption ?? null,
    assignHeaders: async (grid) => {
      const out = await call(env, r, tableHeaderPayload(env.deps.prompts.tableHeaders, grid))
      prov = out.prov
      return out.value
    },
  })
  return {
    ...item,
    extractionMethod: env.deps.selection.tables.method,
    extractionStatus: res.status,
    ...(res.table ? { table: { ...res.table, cells: res.table.cells.map((c) => (c.prov ? { ...c, prov: { ...c.prov, ...(prov ? { callId: prov.callId } : {}) } } : c)) } } : {}),
    warnings: [...item.warnings, ...res.warnings.map((w) => warning(item, w, `Table extraction: ${w}`))],
  }
}

async function secondReadConfidence(env: Env, crop: Uint8Array, read: { readonly shape: ChartShape; readonly chart: CanonicalChart }): Promise<CanonicalItem["confidence"]> {
  const { shape, chart } = read
  const ys = chart.series.flatMap((s) => s.observations.map((o) => o.y)).filter((y): y is number => y !== null)
  const primary = { shape, seriesCount: chart.series.length, yMin: Math.min(...ys), yMax: Math.max(...ys) }
  const checks = validateChart(chart, { maxResidualPx: MAX_RESIDUAL_PX })
  const codeChecks = { calibrationOk: !checks.warnings.some((w) => w.startsWith("calibration")), monotoneX: !checks.warnings.some((w) => w.startsWith("ticks")) }
  try {
    const r = route(env, "extract.check.second", { imageCount: 1, approxInputTokens: 1_500, approxOutputTokens: 200, requiredCapabilities: ["vision", "json_schema"] })
    const out = await call(env, r, imagePayload(crop, env.deps.prompts.checkSecond, { name: "chart_second_read", schema: SecondReadJsonSchema, extra: "" }))
    return confidenceFromChecks(primary, out.value, codeChecks)
  } catch (err) {
    if (err instanceof PolicyStop) return confidenceFromChecks(primary, null, codeChecks)
    throw err
  }
}

function modelRoute(env: Env, entry: ChartSelectionEntry, shape: ChartShape | null) {
  const r = route(env, "extract.chart.series", {
    imageCount: 1, approxInputTokens: 2_000, approxOutputTokens: 1_500, requiredCapabilities: ["vision", "json_schema"],
    chartKind: (shape ? CHART_KIND[shape] : undefined) ?? "unknown",
  })
  if (r.decision.model !== entry.model) throw new PolicyStop(`route ${r.decision.ruleId} names ${r.decision.model}, selection names ${String(entry.model)}`)
  return r
}

const finisher = (item: CanonicalItem, entry: ChartSelectionEntry): Done => (patch, warnings = []) =>
  ({ ...item, extractionMethod: entry.method, ...patch, warnings: [...item.warnings, ...warnings] })

// M3: one model call names the series Path V already read; the values stay from the vector paths.
async function nameSeriesWithModel(env: Env, item: CanonicalItem, job: { readonly entry: ChartSelectionEntry; readonly read: VectorRead }): Promise<string[] | undefined> {
  const { entry, read } = job
  const crop = await loadItemCrop(env, item)
  if (!crop) return undefined
  const extra = `Shape: ${read.shape}. Name each of the ${String(read.series.length)} series in legend order.`
  const out = await call(env, modelRoute(env, entry, read.shape), imagePayload(crop, env.deps.prompts.chartHelperCall, { name: "chart_helper_call", schema: HelperEnvelopeSchema, extra }))
  const calls = (out.value as { calls?: { arguments?: { series?: { name?: unknown }[] } }[] } | null)?.calls
  const named = calls?.[0]?.arguments?.series?.map((s) => (typeof s.name === "string" ? s.name : ""))
  return named?.length === read.series.length && named.every(Boolean) ? named : undefined
}

async function extractVectorChart(env: Env, item: CanonicalItem, job: { readonly entry: ChartSelectionEntry; readonly read: VectorRead; readonly done: Done }): Promise<CanonicalItem> {
  const { entry, read, done } = job
  const names = entry.method === "M3" ? await nameSeriesWithModel(env, item, job) : undefined
  const built = chartFromPathV(read, { itemVersionId: item.itemVersionId, title: item.title, nextSeriesId: env.deps.nextSeriesId, names })
  if (!built.ok) return done({ extractionStatus: "figures_only" }, [warning(item, built.reason, "Vector data did not fit the shape's helper input")])
  const checked = validateChart(built.chart, { maxResidualPx: MAX_RESIDUAL_PX })
  const status = built.axisResolved ? checked.status : "partial"
  return done(
    { chart: built.chart, extractionStatus: status, confidence: status === "complete" ? "high" : "low", provenanceBadge: badge(built.chart) },
    [...(built.axisResolved ? [] : [warning(item, "axis_unresolved", "Fewer than three readable tick labels; values left unresolved")]), ...checked.warnings.map((w) => warning(item, w, w))],
  )
}

async function finishPathI(env: Env, item: CanonicalItem, job: { readonly outcome: PathIOk; readonly r: ReturnType<typeof route>; readonly crop: Uint8Array; readonly prov: CanonicalProvenance; readonly done: Done }): Promise<CanonicalItem> {
  const { outcome, r, crop, prov, done } = job
  const { deps, ctx } = env
  const words = (await deps.pdf.extractPageWordBoxes?.(ctx.pdfPath, item.pageNo)) ?? null
  const chart = chartFromModelInput({ shape: outcome.shape, input: outcome.input }, { itemVersionId: item.itemVersionId, bbox: item.bbox, words, nextSeriesId: deps.nextSeriesId }, {
    errorBound: deps.errorBounds?.(r.decision.ruleId)?.[`path-i.${outcome.shape}`],
    minCalibCharts: deps.minCalibCharts,
    prov,
  })
  const confidence = await secondReadConfidence(env, crop, { shape: outcome.shape, chart })
  const checked = validateChart(chart, { maxResidualPx: MAX_RESIDUAL_PX })
  return done({ chart, extractionStatus: checked.status, confidence, provenanceBadge: badge(chart) }, checked.warnings.map((w) => warning(item, w, w)))
}

function redrawFailure(item: CanonicalItem, reason: RedrawNullReason, done: Done): CanonicalItem {
  const chart: CanonicalChart | undefined = reason === "no_helper_for_shape" ? { chartType: "other", panelCount: 1, extractionMethod: "none", axes: [], series: [] } : undefined
  return done({ extractionStatus: "figures_only", ...(chart ? { chart } : {}) }, [warning(item, reason, `No redraw: ${reason}`)])
}

async function extractModelChart(env: Env, item: CanonicalItem, job: { readonly entry: ChartSelectionEntry; readonly shape: ChartShape | null; readonly done: Done }): Promise<CanonicalItem> {
  const { entry, shape, done } = job
  const r = modelRoute(env, entry, shape)
  const crop = await loadItemCrop(env, item)
  if (!crop) return done({ extractionStatus: "figures_only" }, [warning(item, "no_crop", "No crop to read the chart from")])
  let prov: CanonicalProvenance = {}
  const outcome = await runPathI(async () => {
    const extra = shape ? `Vector paths suggest: ${shape}.` : ""
    const out = await call(env, r, imagePayload(crop, env.deps.prompts.chartHelperCall, { name: "chart_helper_call", schema: HelperEnvelopeSchema, extra }))
    prov = out.prov
    return out.value
  })
  return outcome.ok ? finishPathI(env, item, { outcome, r, crop, prov, done }) : redrawFailure(item, outcome.reason, done)
}

async function extractChart(env: Env, item: CanonicalItem): Promise<CanonicalItem> {
  const { selection, pathV } = env.deps
  const read: PathVRead = await pathV.read({ pdfPath: env.ctx.pdfPath, pageNo: item.pageNo, bbox: item.bbox })
  const shape = read.ok ? read.shape : null
  const chosen = chartEntryFor(selection, shape)
  const entry = chosen.method === "path-i" || read.ok ? chosen : selection.charts.default
  const done = finisher(item, entry)
  return read.ok && entry.method !== "path-i"
    ? extractVectorChart(env, item, { entry, read, done })
    : extractModelChart(env, item, { entry, shape, done })
}

const STRUCTURED_FALLBACK_CODES = new Set(["provider_error", "schema_invalid", "gateway_timeout"])

export function createStage2Extractor(deps: Stage2ExtractorDeps) {
  return {
    async extractItem(ctx: Stage2ItemContext, item: CanonicalItem): Promise<CanonicalItem> {
      if (item.extractionMethod !== STAGE1_PENDING_METHOD) return item
      const env: Env = { deps, ctx }
      try {
        return item.kind === "table" ? await extractTable(env, item) : await extractChart(env, item)
      } catch (err) {
        if (err instanceof PolicyStop) {
          return { ...item, extractionMethod: STAGE2_POLICY_METHOD, warnings: [...item.warnings, warning(item, "policy", `Stage 2 refused before any call: ${err.message}`)] }
        }
        if (err instanceof GatewayError && STRUCTURED_FALLBACK_CODES.has(err.code)) {
          const fallbackMethod = item.kind === "table" ? deps.selection.tables.method : deps.selection.charts.default.method
          return {
            ...item,
            extractionMethod: fallbackMethod,
            extractionStatus: "figures_only",
            provenanceBadge: "unresolved",
            warnings: [...item.warnings, warning(item, err.code, `Structured extraction unavailable: ${err.message}`)],
          }
        }
        throw err
      }
    },
  }
}
