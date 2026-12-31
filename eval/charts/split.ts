import { createHash } from "node:crypto"

import { CHART_SHAPES, type ChartShape } from "../../core/domain/charts/inputs"
import { quantile } from "../stats"
import type { GoldChart } from "./gold"

export const CS_ERROR_ABS_MIN_CHARTS = 10

export type SplitName = "dev" | "calib" | "test"

export interface SplitOptions {
  readonly seed?: string
  readonly minCalibPerShape?: number
}

export interface DocumentSplits<T> {
  readonly dev: readonly T[]
  readonly calib: readonly T[]
  readonly test: readonly T[]
}

export interface ChartGoldSplits extends DocumentSplits<GoldChart> {
  readonly calibCountByShape: Readonly<Record<ChartShape, number>>
  readonly shapesWithoutErrorAbs: readonly ChartShape[]
}

export interface ShapeErrorAbsEntry {
  readonly calibCount: number
  readonly eligible: boolean
  readonly errorAbsPct: number | null
}

export function assignDocumentSplit(docSha256: string, seed = "exhibit-v1"): SplitName {
  const digest = createHash("sha256").update(`${seed}:${docSha256}`).digest()
  const bucket = digest.readUInt32BE(0) % 200
  if (bucket < 60) {
    return "dev"
  }
  if (bucket < 100) {
    return "calib"
  }
  return "test"
}

export function splitByDocument<T>(
  items: readonly T[],
  getDocSha256: (item: T) => string,
  options?: Pick<SplitOptions, "seed">,
): DocumentSplits<T> {
  const seed = options?.seed ?? "exhibit-v1"
  const dev: T[] = []
  const calib: T[] = []
  const test: T[] = []

  for (const item of items) {
    const split = assignDocumentSplit(getDocSha256(item), seed)
    if (split === "dev") {
      dev.push(item)
    } else if (split === "calib") {
      calib.push(item)
    } else {
      test.push(item)
    }
  }

  return { dev, calib, test }
}

function emptyShapeCounts(): Record<ChartShape, number> {
  return {
    line: 0,
    bar: 0,
    stacked_bar: 0,
    area: 0,
    scatter: 0,
    pie: 0,
    dual_axis: 0,
    combo: 0,
  }
}

export function splitChartGold(
  charts: readonly GoldChart[],
  options?: SplitOptions,
): ChartGoldSplits {
  const minCalib = options?.minCalibPerShape ?? CS_ERROR_ABS_MIN_CHARTS
  const splits = splitByDocument(charts, (c) => c.ref.docSha256, options)
  const counts = emptyShapeCounts()

  for (const chart of splits.calib) {
    counts[chart.shape] += 1
  }

  const shapesWithoutErrorAbs = CHART_SHAPES.filter((shape) => counts[shape] < minCalib)

  return {
    ...splits,
    calibCountByShape: counts,
    shapesWithoutErrorAbs,
  }
}

export function computeCalibErrorAbs(
  splits: ChartGoldSplits,
  calibErrorsByShape: Partial<Readonly<Record<ChartShape, readonly number[]>>>,
  minCalibPerShape = CS_ERROR_ABS_MIN_CHARTS,
): Readonly<Record<ChartShape, ShapeErrorAbsEntry>> {
  const entries = {} as Record<ChartShape, ShapeErrorAbsEntry>
  for (const shape of CHART_SHAPES) {
    const calibCount = splits.calibCountByShape[shape]
    const errors = calibErrorsByShape[shape] ?? []
    if (calibCount < minCalibPerShape || errors.length === 0) {
      entries[shape] = { calibCount, eligible: false, errorAbsPct: null }
    } else {
      entries[shape] = {
        calibCount,
        eligible: true,
        errorAbsPct: quantile(errors, 0.975),
      }
    }
  }
  return entries
}

// First n charts in run order (calibration then test), so the planner and the harness cut at the same chart.
export function limitCharts(splits: Pick<ChartGoldSplits, "calib" | "test">, limit: number | undefined): { calib: readonly GoldChart[]; test: readonly GoldChart[] } {
  if (limit === undefined) {
    return { calib: splits.calib, test: splits.test }
  }
  const calib = splits.calib.slice(0, limit)
  return { calib, test: splits.test.slice(0, limit - calib.length) }
}
