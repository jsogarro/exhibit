import type { RunSummary, ShapeErrorBound } from "../../core/domain/ai/rule-table"
import { type ChartShape, chartInputJsonSchemas } from "../../core/domain/charts/inputs"
import type { GoldChart } from "./gold"
import type { ChartHarnessOptions } from "./harness"
import { type ChartEvalCase, type ChartEvalReport, evaluateChartPredictions, type ShapeMetricsReport } from "./metrics"
import { promptSha256, sha256 } from "./run"
import { CS_ERROR_ABS_MIN_CHARTS, type SplitName, splitChartGold } from "./split"
import type { ChartMethod, ChartMethodId, ChartModelCaller } from "./types"

export interface ArmEvaluation {
  readonly arm: ChartMethodId
  readonly model: string | null
  readonly partitions: readonly SplitName[]
  readonly report: ChartEvalReport
  readonly costUsd: number
}

export interface ShapeChoice {
  readonly method: ChartMethodId
  readonly model: string | null
  readonly seriesRecallLow: number
  readonly p975PointErrorPct: number
  readonly reason: string | null
}

export interface MethodChoiceRecord {
  readonly schemaVersion: "cs.eval.method-choice/1"
  readonly partitions: readonly SplitName[]
  readonly costCeilingUsd: number
  readonly byShape: Readonly<Partial<Record<ChartShape, ShapeChoice>>>
}

const SELECTION_PARTITIONS: readonly SplitName[] = ["dev", "calib"]
const costPerChart = (e: ArmEvaluation): number => (e.report.totalCharts === 0 ? 0 : e.costUsd / e.report.totalCharts)

// Per shape: the best series-recall lower bound (ties: lower p97.5 point error) among arms whose cost per chart is within the ceiling.
export function chooseMethods(evals: readonly ArmEvaluation[], opts: { readonly costCeilingUsd: number }): MethodChoiceRecord {
  const onTest = evals.find((e) => e.partitions.includes("test"))
  if (onTest) throw new Error(`Method choice refuses the test partition (arm ${onTest.arm})`)
  const shapes = [...new Set(evals.flatMap((e) => Object.keys(e.report.byShape) as ChartShape[]))]
  const byShape: Partial<Record<ChartShape, ShapeChoice>> = {}
  for (const shape of shapes) {
    const ranked = evals
      .flatMap((e) => {
        const s = e.report.byShape[shape]
        return s && s.chartCount > 0 ? [{ e, s }] : []
      })
      .toSorted((a, b) => b.s.seriesRecall.low - a.s.seriesRecall.low || a.s.p975PointErrorPct.point - b.s.p975PointErrorPct.point)
    const winner = ranked.find((r) => costPerChart(r.e) <= opts.costCeilingUsd)
    if (!winner) continue
    const best = ranked[0]
    byShape[shape] = {
      method: winner.e.arm,
      model: winner.e.model,
      seriesRecallLow: winner.s.seriesRecall.low,
      p975PointErrorPct: winner.s.p975PointErrorPct.point,
      reason: best === winner ? null : `${best.e.arm} costs $${String(costPerChart(best.e))} per chart, over the $${String(opts.costCeilingUsd)} ceiling; ${winner.e.arm} is the next eligible arm`,
    }
  }
  return { schemaVersion: "cs.eval.method-choice/1", partitions: SELECTION_PARTITIONS, costCeilingUsd: opts.costCeilingUsd, byShape }
}

export interface SelectionArm {
  readonly method: ChartMethod
  readonly model: string | null
}

export interface MethodSelectionResult {
  readonly evaluations: readonly ArmEvaluation[]
  readonly record: MethodChoiceRecord
  // The gate-run summary the rule row's gate.run names; error_abs lives here, never on the row.
  readonly summary: RunSummary
}

export interface MethodSelectionOptions {
  readonly gold: readonly GoldChart[]
  readonly arms: readonly SelectionArm[]
  readonly caller: ChartModelCaller
  readonly costCeilingUsd: number
  readonly route: { readonly model: string; readonly provider: string; readonly tableVersion: string }
  readonly runId: string
  readonly now: Date
  readonly inputFor?: ChartHarnessOptions["inputFor"]
  readonly seed?: string
  readonly minCalibPerShape?: number
}

async function runCases(charts: readonly GoldChart[], arm: SelectionArm, o: MethodSelectionOptions): Promise<ChartEvalCase[]> {
  const inputFor = o.inputFor ?? ((gold: GoldChart) => ({ cropDescription: gold.ref.titleFingerprint, textLayer: "" }))
  const cases: ChartEvalCase[] = []
  for (const gold of charts) {
    const res = await arm.method.extract({ ref: gold.ref, expectedShape: gold.shape, ...inputFor(gold) }, o.caller)
    cases.push({ gold, prediction: res.ok ? res.prediction : null, ...(res.ok ? {} : { failureReason: res.reason }), costUsd: res.costUsd, latencyMs: res.latencyMs })
  }
  return cases
}

// Runs every arm on the dev and calib partitions only (never test), then chooses per shape.
export async function runMethodSelection(o: MethodSelectionOptions): Promise<MethodSelectionResult> {
  const minCalib = o.minCalibPerShape ?? CS_ERROR_ABS_MIN_CHARTS
  const splits = splitChartGold(o.gold, { seed: o.seed, minCalibPerShape: minCalib })
  const evaluations: ArmEvaluation[] = []
  const metrics: Record<string, number> = {}
  const errorAbsByShape: Record<string, ShapeErrorBound> = {}
  for (const arm of o.arms) {
    const id = arm.method.id
    const calib = await runCases(splits.calib, arm, o)
    const all = [...(await runCases(splits.dev, arm, o)), ...calib]
    const report = evaluateChartPredictions(all)
    const costUsd = all.reduce((sum, c) => sum + c.costUsd, 0)
    evaluations.push({ arm: id, model: arm.model, partitions: SELECTION_PARTITIONS, report, costUsd })
    metrics[`${id}.costUsd`] = costUsd
    for (const [shape, s] of Object.entries(report.byShape)) {
      metrics[`${id}.${shape}.charts`] = s.chartCount
      metrics[`${id}.${shape}.seriesRecallLow`] = s.seriesRecall.low
      metrics[`${id}.${shape}.p975PointErrorPct`] = s.p975PointErrorPct.point
    }
    for (const [shape, s] of Object.entries(evaluateChartPredictions(calib).byShape) as [ChartShape, ShapeMetricsReport][]) {
      const calibCount = splits.calibCountByShape[shape]
      if (calibCount >= minCalib && Number.isFinite(s.p975PointErrorPct.point)) errorAbsByShape[`${id}.${shape}`] = { errorAbs: s.p975PointErrorPct.point, calibCount }
    }
  }
  const summary: RunSummary = {
    schemaVersion: "cs.eval.run/1", runId: o.runId, gateId: "P2", task: "extract.chart.series",
    model: o.route.model, provider: o.route.provider, tableVersion: o.route.tableVersion,
    promptSha256: promptSha256(), schemaSha256: sha256(JSON.stringify(chartInputJsonSchemas())), result: "pass",
    metrics: Object.fromEntries(Object.entries(metrics).filter(([, v]) => Number.isFinite(v))),
    errorAbsByShape, createdAt: o.now.toISOString(),
  }
  return { evaluations, record: chooseMethods(evaluations, { costCeilingUsd: o.costCeilingUsd }), summary }
}
