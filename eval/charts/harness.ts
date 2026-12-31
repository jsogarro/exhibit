import type { ChartShape } from "../../core/domain/charts/inputs"
import type { GoldChart } from "./gold"
import { type ChartEvalCase, type ChartEvalReport, evaluateChartPredictions } from "./metrics"
import {
  type ChartGoldSplits,
  computeCalibErrorAbs,
  CS_ERROR_ABS_MIN_CHARTS,
  type ShapeErrorAbsEntry,
  limitCharts,
  splitChartGold,
} from "./split"
import { type ChartExtractionInput, type ChartMethod, type ChartModelCaller, type ChartPredictionSeries, formatChartId } from "./types"

export interface ChartHarnessOptions {
  readonly gold: readonly GoldChart[]
  readonly method: ChartMethod
  readonly caller: ChartModelCaller
  readonly minCalibPerShape?: number
  readonly seed?: string
  readonly limit?: number
  readonly inputFor?: (gold: GoldChart) => Pick<ChartExtractionInput, "cropDescription" | "textLayer" | "imageDataUrl">
}

export interface ChartHarnessResult {
  readonly method: ChartMethod["id"]
  readonly splits: ChartGoldSplits
  readonly calibReport: ChartEvalReport
  readonly testReport: ChartEvalReport
  readonly calibErrorAbs: Readonly<Record<ChartShape, ShapeErrorAbsEntry>>
  readonly failures: readonly ChartFailure[]
}

export interface ChartFailure {
  readonly chartId: string
  readonly reason: string
  readonly detail?: string
}

async function runPartition(
  charts: readonly GoldChart[],
  method: ChartMethod,
  caller: ChartModelCaller,
  inputFor: NonNullable<ChartHarnessOptions["inputFor"]>,
  failures: ChartFailure[],
): Promise<ChartEvalCase[]> {
  const cases: ChartEvalCase[] = []
  for (const gold of charts) {
    const res = await method.extract(
      {
        ref: gold.ref,
        expectedShape: gold.shape,
        ...inputFor(gold),
      },
      caller,
    )
    if (!res.ok) {
      failures.push({ chartId: formatChartId(gold.ref), reason: res.reason, ...(res.detail ? { detail: res.detail } : {}) })
    }
    cases.push({
      gold,
      prediction: res.ok ? res.prediction : null,
      failureReason: res.ok ? undefined : res.reason,
      costUsd: res.costUsd,
      latencyMs: res.latencyMs,
    })
  }
  return cases
}

function collectSeriesErrors(
  goldSeries: GoldChart["series"][number],
  predSeries: ChartPredictionSeries,
  span: number,
): number[] {
  const predByX = new Map(predSeries.points.map((p) => [String(p.x).trim().toLowerCase(), p]))
  const out: number[] = []
  for (const gp of goldSeries.points) {
    const pp = predByX.get(String(gp.x).trim().toLowerCase())
    if (pp && gp.y !== null && pp.y !== null) {
      out.push((Math.abs(pp.y - gp.y) / span) * 100)
    }
  }
  return out
}

function collectCaseErrors(item: ChartEvalCase): number[] {
  if (!item.prediction) {
    return []
  }
  const predByName = new Map(item.prediction.series.map((s) => [s.name.trim().toLowerCase(), s]))
  const errors: number[] = []
  for (const gs of item.gold.series) {
    const ps = predByName.get(gs.name.trim().toLowerCase())
    if (!ps) {
      continue
    }
    const span = gs.axis === "right" ? (item.gold.axes.yRight?.span ?? 1) : (item.gold.axes.yLeft?.span ?? 1)
    errors.push(...collectSeriesErrors(gs, ps, span))
  }
  return errors
}

function collectErrorsByShape(
  cases: readonly ChartEvalCase[],
): Partial<Record<ChartShape, number[]>> {
  const byShape: Partial<Record<ChartShape, number[]>> = {}
  for (const c of cases) {
    const bucket = byShape[c.gold.shape] ?? []
    byShape[c.gold.shape] = bucket
    bucket.push(...collectCaseErrors(c))
  }
  return byShape
}

export async function runChartHarness(options: ChartHarnessOptions): Promise<ChartHarnessResult> {
  const minCalib = options.minCalibPerShape ?? CS_ERROR_ABS_MIN_CHARTS
  const splits = splitChartGold(options.gold, {
    seed: options.seed,
    minCalibPerShape: minCalib,
  })
  const inputFor = options.inputFor ?? ((gold: GoldChart) => ({ cropDescription: gold.ref.titleFingerprint, textLayer: "" }))
  const run = limitCharts(splits, options.limit)
  const failures: ChartFailure[] = []
  const calibCases = await runPartition(run.calib, options.method, options.caller, inputFor, failures)
  const testCases = await runPartition(run.test, options.method, options.caller, inputFor, failures)

  const calibReport = evaluateChartPredictions(calibCases)
  const testReport = evaluateChartPredictions(testCases)
  const calibErrorAbs = computeCalibErrorAbs(splits, collectErrorsByShape(calibCases), minCalib)

  return {
    method: options.method.id,
    splits,
    calibReport,
    testReport,
    calibErrorAbs,
    failures,
  }
}
