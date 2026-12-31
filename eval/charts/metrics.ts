import type { ChartShape } from "../../core/domain/charts/inputs"
import { bootstrapInterval, quantile, type StatInterval, wilsonInterval } from "../stats"
import type { GoldChart } from "./gold"
import type { ChartPrediction, ChartPredictionSeries } from "./types"
import { alignPoints } from "./x-align"

export type { ChartPrediction }

export const HIGH_CONFIDENCE_P90_BOUND_PCT = 3
const LABEL_EPS = 1e-9

export interface ChartEvalCase {
  readonly gold: GoldChart
  readonly prediction: ChartPrediction | null
  readonly failureReason?: string
  readonly costUsd: number
  readonly latencyMs: number
}

export interface ShapeMetricsReport {
  readonly shape: ChartShape
  readonly chartCount: number
  readonly failedCount: number
  readonly seriesRecall: StatInterval
  readonly axisAccuracy: StatInterval
  readonly medianPointErrorPct: StatInterval
  readonly p90PointErrorPct: StatInterval
  readonly p975PointErrorPct: StatInterval
  readonly completeness: StatInterval
  // Completeness counting only points whose period or label matched exactly, with no nearest-period fallback.
  readonly completenessExact: StatInterval
  // Median distance, in gold periods, between a gold point and the prediction scored against it.
  readonly medianXOffsetPeriods: number
  readonly labelledPrecision: StatInterval
  readonly confidenceCalibration: StatInterval
  readonly highConfidenceEnabled: boolean
  readonly medianCostUsd: number
  readonly medianLatencyMs: number
}

export interface ChartEvalReport {
  readonly byShape: Readonly<Partial<Record<ChartShape, ShapeMetricsReport>>>
  readonly totalCharts: number
  readonly totalFailed: number
}

interface CaseScore {
  readonly failed: boolean
  readonly goldSeries: number
  readonly matchedSeries: number
  readonly axisCorrect: number
  readonly goldPoints: number
  readonly recoveredPoints: number
  readonly recoveredExact: number
  readonly xOffsets: readonly number[]
  readonly labelledPred: number
  readonly labelledCorrect: number
  readonly highConf: boolean
  readonly highConfOk: boolean
  readonly pointErrorsPct: readonly number[]
  readonly costUsd: number
  readonly latencyMs: number
}

interface SeriesScore {
  readonly recovered: number
  readonly recoveredExact: number
  readonly xOffsets: readonly number[]
  readonly labelledPred: number
  readonly labelledCorrect: number
  readonly errors: readonly number[]
}

function normKey(value: string): string {
  return String(value).trim().toLowerCase()
}

function resolveAxisSpan(gold: GoldChart, axis: "left" | "right" | "none"): number {
  if (axis === "right" && gold.axes.yRight) {
    return gold.axes.yRight.span
  }
  if (gold.axes.yLeft) {
    return gold.axes.yLeft.span
  }
  const sum = gold.series
    .flatMap((s) => s.points)
    .reduce((acc, p) => acc + (typeof p.y === "number" ? Math.abs(p.y) : 0), 0)
  return sum > 0 ? sum : 1
}

function labelMatches(
  gp: GoldChart["series"][number]["points"][number],
  pp: ChartPredictionSeries["points"][number],
): boolean {
  if (!gp.labelled) {
    return false
  }
  if (gp.y === null && pp.y === null) {
    return true
  }
  return gp.y !== null && pp.y !== null && Math.abs(pp.y - gp.y) <= LABEL_EPS
}

function scorePoint(
  gp: GoldChart["series"][number]["points"][number],
  pp: ChartPredictionSeries["points"][number],
  span: number,
): { readonly recovered: number; readonly labelledPred: number; readonly labelledCorrect: number; readonly error: number | null } {
  const error =
    gp.y === null || pp.y === null ? null : (Math.abs(pp.y - gp.y) / span) * 100
  const recovered = error !== null || (gp.y === null && pp.y === null) ? 1 : 0
  const labelledPred = pp.labelled ? 1 : 0
  const labelledCorrect = pp.labelled && labelMatches(gp, pp) ? 1 : 0
  return { recovered, labelledPred, labelledCorrect, error }
}

function scoreMatchedSeries(
  gold: GoldChart,
  goldSeries: GoldChart["series"][number],
  predSeries: ChartPredictionSeries,
): SeriesScore {
  const span = resolveAxisSpan(gold, goldSeries.axis)
  const aligned = alignPoints(goldSeries.points, predSeries.points)
  let recovered = 0
  let recoveredExact = 0
  let labelledPred = 0
  let labelledCorrect = 0
  const errors: number[] = []
  const xOffsets: number[] = []

  for (const { gp, pp, offset } of aligned) {
    const pt = scorePoint(gp, pp, span)
    recovered += pt.recovered
    recoveredExact += offset === 0 ? pt.recovered : 0
    labelledPred += pt.labelledPred
    labelledCorrect += pt.labelledCorrect
    xOffsets.push(offset)
    if (pt.error !== null) {
      errors.push(pt.error)
    }
  }
  return { recovered, recoveredExact, xOffsets, labelledPred, labelledCorrect, errors }
}

function emptyCaseScore(item: ChartEvalCase, goldSeries: number, goldPoints: number): CaseScore {
  return {
    failed: true,
    goldSeries,
    matchedSeries: 0,
    axisCorrect: 0,
    goldPoints,
    recoveredPoints: 0,
    recoveredExact: 0,
    xOffsets: [],
    labelledPred: 0,
    labelledCorrect: 0,
    highConf: false,
    highConfOk: false,
    pointErrorsPct: [],
    costUsd: item.costUsd,
    latencyMs: item.latencyMs,
  }
}

function scoreCase(item: ChartEvalCase): CaseScore {
  const goldSeries = item.gold.series.length
  const goldPoints = item.gold.series.reduce((sum, s) => sum + s.points.length, 0)
  if (!item.prediction) {
    return emptyCaseScore(item, goldSeries, goldPoints)
  }

  const predByName = new Map(item.prediction.series.map((s) => [normKey(s.name), s]))
  let matchedSeries = 0
  let axisCorrect = 0
  let recoveredPoints = 0
  let recoveredExact = 0
  const xOffsets: number[] = []
  let labelledPred = 0
  let labelledCorrect = 0
  const pointErrorsPct: number[] = []

  for (const gs of item.gold.series) {
    const ps = predByName.get(normKey(gs.name))
    if (!ps) {
      continue
    }
    matchedSeries += 1
    axisCorrect += ps.axis === gs.axis ? 1 : 0
    const delta = scoreMatchedSeries(item.gold, gs, ps)
    recoveredPoints += delta.recovered
    recoveredExact += delta.recoveredExact
    xOffsets.push(...delta.xOffsets)
    labelledPred += delta.labelledPred
    labelledCorrect += delta.labelledCorrect
    pointErrorsPct.push(...delta.errors)
  }

  const highConf = item.prediction.confidence === "high"
  const highConfOk =
    highConf && pointErrorsPct.length > 0 && quantile(pointErrorsPct, 0.9) <= HIGH_CONFIDENCE_P90_BOUND_PCT

  return {
    failed: false,
    goldSeries,
    matchedSeries,
    axisCorrect,
    goldPoints,
    recoveredPoints,
    recoveredExact,
    xOffsets,
    labelledPred,
    labelledCorrect,
    highConf,
    highConfOk,
    pointErrorsPct,
    costUsd: item.costUsd,
    latencyMs: item.latencyMs,
  }
}

function aggregateShapeScores(shape: ChartShape, scores: readonly CaseScore[], seed: number): ShapeMetricsReport {
  const sum = (pick: (s: CaseScore) => number): number => scores.reduce((total, s) => total + pick(s), 0)
  const acc = { pointErrorsPct: scores.flatMap((s) => s.pointErrorsPct) }
  const highConfTotal = sum((s) => (s.highConf ? 1 : 0))
  const confidenceCalibration = wilsonInterval(sum((s) => (s.highConfOk ? 1 : 0)), highConfTotal)

  return {
    shape,
    chartCount: scores.length,
    failedCount: sum((s) => (s.failed ? 1 : 0)),
    seriesRecall: wilsonInterval(sum((s) => s.matchedSeries), sum((s) => s.goldSeries)),
    axisAccuracy: wilsonInterval(sum((s) => s.axisCorrect), sum((s) => s.matchedSeries)),
    medianPointErrorPct: bootstrapInterval(acc.pointErrorsPct, (xs) => quantile(xs, 0.5), { seed }),
    p90PointErrorPct: bootstrapInterval(acc.pointErrorsPct, (xs) => quantile(xs, 0.9), { seed }),
    p975PointErrorPct: bootstrapInterval(acc.pointErrorsPct, (xs) => quantile(xs, 0.975), {
      seed,
    }),
    completeness: wilsonInterval(sum((s) => s.recoveredPoints), sum((s) => s.goldPoints)),
    completenessExact: wilsonInterval(sum((s) => s.recoveredExact), sum((s) => s.goldPoints)),
    medianXOffsetPeriods: quantile(scores.flatMap((s) => s.xOffsets), 0.5),
    labelledPrecision: wilsonInterval(sum((s) => s.labelledCorrect), sum((s) => s.labelledPred)),
    confidenceCalibration,
    highConfidenceEnabled: highConfTotal > 0 && confidenceCalibration.low >= 0.95,
    medianCostUsd: quantile(scores.map((s) => s.costUsd), 0.5),
    medianLatencyMs: quantile(scores.map((s) => s.latencyMs), 0.5),
  }
}

export function evaluateChartPredictions(
  cases: readonly ChartEvalCase[],
  options?: { readonly seed?: number },
): ChartEvalReport {
  const seed = options?.seed ?? 42
  const grouped = new Map<ChartShape, CaseScore[]>()

  for (const item of cases) {
    const list = grouped.get(item.gold.shape) ?? []
    list.push(scoreCase(item))
    grouped.set(item.gold.shape, list)
  }

  const byShape: Partial<Record<ChartShape, ShapeMetricsReport>> = {}
  let totalFailed = 0
  for (const [shape, scores] of grouped.entries()) {
    const report = aggregateShapeScores(shape, scores, seed)
    byShape[shape] = report
    totalFailed += report.failedCount
  }

  return { byShape, totalCharts: cases.length, totalFailed }
}
