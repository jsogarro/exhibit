import { describe, expect, it } from "vitest"

import type { GoldChart } from "../../../eval/charts/gold"
import { evaluateChartPredictions } from "../../../eval/charts/metrics"
import type { ChartPrediction } from "../../../eval/charts/types"

type X = string | number

const REF = { docSha256: "c".repeat(64), page: 1, regionOrdinal: 0, titleFingerprint: "x-align" }

function gold(xs: readonly X[]): GoldChart {
  return {
    ref: REF,
    shape: "line",
    origin: "vector",
    hasPrintedLabels: false,
    axes: { x: { label: "T" }, yLeft: { label: "V", span: 100 } },
    series: [{ name: "S", axis: "left", points: xs.map((x, i) => ({ x, y: 10 * (i + 1), labelled: false })) }],
  }
}

// Predicts y = gold y + 1 so a matched point has a known 1 % error.
function predict(xs: readonly X[], ys: readonly number[]): ChartPrediction {
  return { ref: REF, shape: "line", confidence: "low", series: [{ name: "S", axis: "left", points: xs.map((x, i) => ({ x, y: ys[i], labelled: false })) }] }
}

function score(goldXs: readonly X[], predXs: readonly X[], predYs?: readonly number[]) {
  const g = gold(goldXs)
  const ys = predYs ?? predXs.map((_, i) => 10 * (i + 1) + 1)
  const shape = evaluateChartPredictions([{ gold: g, prediction: predict(predXs, ys), costUsd: 0, latencyMs: 0 }]).byShape.line
  if (!shape) throw new Error("no line report")
  return shape
}

describe("eval/charts x alignment", () => {
  it("AC-97@M1: quarters match across publisher and model spellings", () => {
    const r = score(["2000 Q1", "2000 Q2", "2000 Q3", "2000 Q4"], ["2000-Q1", "Q2 2000", "2000Q3", "Q4-2000"])
    expect(r.completeness.point).toBe(1)
    expect(r.medianPointErrorPct.point).toBeCloseTo(1, 9)
  })

  it("AC-97@M1: months match month names, ISO months and month-end dates", () => {
    const r = score(["Jan 1997", "Feb 1997", "Mar 1997"], ["1997-01", "February 1997", "1997-03-31"])
    expect(r.completeness.point).toBe(1)
  })

  it("AC-97@M1: years match whether numbers or strings on either side", () => {
    const r = score([2000, "2001"], ["2000", 2001])
    expect(r.completeness.point).toBe(1)
  })

  it("AC-97@M1: categories match ignoring case and whitespace", () => {
    const r = score(["Real Estate", "Other"], [" real  estate ", "OTHER"])
    expect(r.completeness.point).toBe(1)
  })

  it("AC-97@M1: a coarser prediction (a year tick) matches the first gold point inside that period and no other", () => {
    const r = score(["2000 Q1", "2000 Q2", "2001 Q1"], ["2000", "2002"], [11, 99])
    // 2000 -> Q1 2000 (the first gold quarter in 2000); 2002 has no gold point, so it is dropped rather than snapped
    expect(r.completeness.point).toBeCloseTo(1 / 3, 9)
    expect(r.completenessExact.point).toBeCloseTo(1 / 3, 9)
    expect(r.medianPointErrorPct.point).toBeCloseTo(1, 9)
  })

  it("AC-97@M1: year ticks match dated gold, including US month/day/year strings", () => {
    const r = score(["7/2/1967", "7/2/1968", "Jan. 1997"], ["1967", "1968"])
    expect(r.completeness.point).toBeCloseTo(2 / 3, 9)
    expect(score(["1/16/1996", "2/15/1996"], ["1996-01-16", "1996-02-15"]).completenessExact.point).toBe(1)
  })

  it("AC-97@M1: a finer prediction matches the gold period that contains it", () => {
    expect(score([2000, 2001], ["2000-06", "2001-03-01"]).completeness.point).toBe(1)
  })

  it("AC-97@M1: month-end dates fall in the quarter and half that contain them", () => {
    expect(score(["2000 Q1", "2000 Q2"], ["2000-03-31", "2000-06-30"]).completeness.point).toBe(1)
    expect(score(["2000 H1", "2000 H2"], ["2000-06-30", "2000-07-01"]).completeness.point).toBe(1)
  })

  it("AC-97@M1: a predicted period between gold periods matches the nearest gold period and records the offset, without interpolating gold", () => {
    const r = score([2000, 2001, 2010], [2005], [21])
    // 2005 is 4 periods from 2001 (gold y = 20) and 5 from 2010: scored against 2001's value, not an interpolation
    expect(r.completeness.point).toBeCloseTo(1 / 3, 9)
    expect(r.completenessExact.point).toBe(0)
    expect(r.medianXOffsetPeriods).toBe(4)
    expect(r.medianPointErrorPct.point).toBeCloseTo(1, 9)
  })

  it("AC-97@M1: predictions outside the gold range are dropped, and each gold point takes only its closest prediction", () => {
    const r = score([2000, 2010], [1990, 2003, 2004, 2020], [0, 11, 99, 0])
    expect(r.completeness.point).toBeCloseTo(1 / 2, 9)
    expect(r.medianXOffsetPeriods).toBe(3)
    expect(r.medianPointErrorPct.point).toBeCloseTo(1, 9)
  })

  it("AC-97@M1: exact matches report zero offset and full exact completeness", () => {
    const r = score([2000, 2001], [2000, 2001])
    expect(r.completenessExact.point).toBe(1)
    expect(r.medianXOffsetPeriods).toBe(0)
  })
})
