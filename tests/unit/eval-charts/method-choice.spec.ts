import { describe, expect, it } from "vitest"

import type { ChartShape } from "../../../core/domain/charts/inputs"
import { type ArmEvaluation, chooseMethods } from "../../../eval/charts/method-choice"
import type { ChartEvalReport, ShapeMetricsReport } from "../../../eval/charts/metrics"
import type { StatInterval } from "../../../eval/stats"
import type { ChartMethodId } from "../../../eval/charts/types"

const iv = (point: number, low = point, n = 20): StatInterval => ({ point, low, high: point, n })

function shapeReport(shape: ChartShape, [recallLow, p975]: readonly [number, number], charts = 20): ShapeMetricsReport {
  return {
    shape, chartCount: charts, failedCount: 0, seriesRecall: iv(recallLow + 0.05, recallLow), axisAccuracy: iv(1),
    medianPointErrorPct: iv(p975 / 2), p90PointErrorPct: iv(p975 * 0.8), p975PointErrorPct: iv(p975), completeness: iv(1),
    completenessExact: iv(1), medianXOffsetPeriods: 0, labelledPrecision: iv(1), confidenceCalibration: iv(1),
    highConfidenceEnabled: false, medianCostUsd: 0, medianLatencyMs: 0,
  }
}

function arm([id, model]: readonly [ChartMethodId, string | null], costPerChart: number, shapes: Partial<Record<ChartShape, [number, number]>>): ArmEvaluation {
  const byShape = Object.fromEntries(Object.entries(shapes).map(([s, [low, p975]]) => [s, shapeReport(s as ChartShape, [low, p975])]))
  const report: ChartEvalReport = { byShape, totalCharts: 20 * Object.keys(shapes).length, totalFailed: 0 }
  return { arm: id, model, partitions: ["dev", "calib"], report, costUsd: costPerChart * report.totalCharts }
}

const CEILING = 0.03
const EVALS: readonly ArmEvaluation[] = [
  arm(["M1", null], 0, { line: [0.9, 4], bar: [0.7, 6] }),
  arm(["M2", "google/gemini-2.5-flash-lite"], 0.01, { line: [0.6, 20], bar: [0.6, 20], area: [0.6, 30] }),
  arm(["M3", "google/gemini-2.5-flash-lite"], 0.005, { line: [0.88, 4], bar: [0.85, 5] }),
  arm(["M4", "google/gemini-2.5-flash-lite"], 0.01, { line: [0.5, 40], bar: [0.5, 40], area: [0.5, 40] }),
  arm(["M5", "google/gemini-2.5-flash-lite"], 0.02, { line: [0.6, 20], bar: [0.6, 20], area: [0.55, 25] }),
  arm(["path-i", "google/gemini-2.5-flash-lite"], 0.05, { line: [0.8, 15], bar: [0.8, 15], area: [0.95, 3] }),
]

describe("eval/charts method choice", () => {
  it("AC-97: the per-shape method is re-selected over M1-M5 and Path I on the dev and calib partitions, and the record names the winner; the test partition is refused", () => {
    const record = chooseMethods(EVALS, { costCeilingUsd: CEILING })
    expect(record.partitions).toEqual(["dev", "calib"])
    // A Path V winner carries no model; an M3 hybrid winner carries its model.
    expect(record.byShape.line).toMatchObject({ method: "M1", model: null, seriesRecallLow: 0.9, reason: null })
    expect(record.byShape.bar).toMatchObject({ method: "M3", model: "google/gemini-2.5-flash-lite", reason: null })
    // Path I has the best lower bound on area but costs more per chart than the ceiling: the next eligible arm wins and the record says why.
    expect(record.byShape.area?.method).toBe("M2")
    expect(record.byShape.area?.reason).toMatch(/path-i.*0\.05.*0\.03 ceiling.*M2/)

    expect(() => chooseMethods([...EVALS, { ...EVALS[0], partitions: ["calib", "test"] }], { costCeilingUsd: CEILING })).toThrow(/test partition/)
  })
})
