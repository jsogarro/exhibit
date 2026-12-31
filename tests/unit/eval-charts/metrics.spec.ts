import { describe, expect, it } from "vitest"

import type { GoldChart } from "../../../eval/charts/gold"
import { evaluateChartPredictions, type ChartPrediction } from "../../../eval/charts/metrics"

function makeGoldLineChart(ordinal: number, pointValues: readonly number[]): GoldChart {
  return {
    ref: {
      docSha256: String(ordinal).padStart(64, "a"),
      page: 1,
      regionOrdinal: ordinal,
      titleFingerprint: `line-${String(ordinal)}`,
    },
    shape: "line",
    origin: "vector",
    hasPrintedLabels: true,
    axes: {
      x: { label: "T" },
      yLeft: { label: "Value", unit: "%", span: 100 },
    },
    series: [
      {
        name: "S1",
        axis: "left",
        points: pointValues.map((y, idx) => ({
          x: `p${String(idx)}`,
          y,
          labelled: idx === 0,
        })),
      },
      {
        name: "S2",
        axis: "left",
        points: [{ x: "p0", y: 50, labelled: false }],
      },
    ],
  }
}

describe("eval/charts metrics", () => {
  it("AC-97@M1: the harness emits per-shape metrics with intervals on synthetic fixtures", () => {
    const errorsPct = Array.from({ length: 40 }, (_, i) => i * 0.5)
    const goldChart = makeGoldLineChart(1, errorsPct.map(() => 10))

    const predChart: ChartPrediction = {
      ref: goldChart.ref,
      shape: "line",
      confidence: "high",
      series: [
        {
          name: "S1",
          axis: "left",
          points: errorsPct.map((err, idx) => ({
            x: `p${String(idx)}`,
            y: 10 + err,
            labelled: idx === 0,
          })),
        },
      ],
    }

    const dualGold: GoldChart = {
      ref: {
        docSha256: "b".repeat(64),
        page: 2,
        regionOrdinal: 0,
        titleFingerprint: "dual-0",
      },
      shape: "dual_axis",
      origin: "raster",
      hasPrintedLabels: true,
      axes: {
        x: { label: "Quarter" },
        yLeft: { label: "Rate", unit: "%", span: 10 },
        yRight: { label: "Spread", unit: "bp", span: 200 },
      },
      series: [
        {
          name: "Left",
          axis: "left",
          points: [{ x: "Q1", y: 5, labelled: true }],
        },
        {
          name: "Right",
          axis: "right",
          points: [{ x: "Q1", y: 100, labelled: true }],
        },
      ],
    }

    const dualPred: ChartPrediction = {
      ref: dualGold.ref,
      shape: "dual_axis",
      confidence: "high",
      series: [
        {
          name: "Left",
          axis: "left",
          points: [{ x: "Q1", y: 5, labelled: true }],
        },
        {
          name: "Right",
          axis: "left",
          points: [{ x: "Q1", y: 102, labelled: true }],
        },
      ],
    }

    const report = evaluateChartPredictions([
      { gold: goldChart, prediction: predChart, costUsd: 0.01, latencyMs: 120 },
      { gold: dualGold, prediction: dualPred, costUsd: 0.02, latencyMs: 180 },
    ])

    const line = report.byShape.line
    const dual = report.byShape.dual_axis
    expect(line).toBeDefined()
    expect(dual).toBeDefined()
    if (!line || !dual) {
      throw new Error("Expected line and dual_axis shape reports")
    }
    expect(line.seriesRecall.point).toBeCloseTo(0.5, 6)
    expect(line.seriesRecall.low).toBeLessThan(line.seriesRecall.point)
    expect(line.seriesRecall.high).toBeGreaterThan(line.seriesRecall.point)

    expect(line.axisAccuracy.point).toBeCloseTo(1, 6)
    expect(line.completeness.point).toBeCloseTo(40 / 41, 6)
    expect(line.labelledPrecision.point).toBeCloseTo(1, 6)

    expect(line.medianPointErrorPct.point).toBeCloseTo(9.75, 4)
    expect(line.p90PointErrorPct.point).toBeCloseTo(17.55, 4)
    expect(line.p975PointErrorPct.point).toBeCloseTo(19.0125, 4)
    expect(line.p975PointErrorPct.point).toBeGreaterThan(18.6)
    expect(line.p975PointErrorPct.low).toBeLessThanOrEqual(line.p975PointErrorPct.point)
    expect(line.p975PointErrorPct.high).toBeGreaterThanOrEqual(line.p975PointErrorPct.point)

    expect(line.confidenceCalibration.point).toBeCloseTo(0, 6)
    expect(line.confidenceCalibration.n).toBe(1)

    expect(dual.axisAccuracy.point).toBeCloseTo(0.5, 6)
    expect(dual.labelledPrecision.point).toBeCloseTo(0.5, 6)
    expect(dual.confidenceCalibration.point).toBeCloseTo(1, 6)
  })
})
