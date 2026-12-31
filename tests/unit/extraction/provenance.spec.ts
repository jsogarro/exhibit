import { describe, expect, it } from "vitest"

import { parseChartInput } from "../../../core/domain/charts/inputs"
import { chartFromModelInput } from "../../../core/domain/extraction/charts/provenance"
import type { PageWordBox } from "../../../core/domain/extraction/stage1/tables"
import type { Id } from "../../../core/domain/ids"

const BBOX = { x: 0.1, y: 0.1, w: 0.5, h: 0.4 }
const INPUT = parseChartInput("line", {
  title: "Inflation",
  xAxis: { label: "Year" },
  yAxis: { label: "Percent", unit: "%" },
  series: [{ name: "CPI", x: [2021, 2022, 2023], y: [4.7, 8, 4.1], labelledIndices: [1, 2] }],
})
const word = (text: string, x: number, y: number): PageWordBox => ({ text, x, y, w: 0.03, h: 0.01 })
// "8.0" is printed inside the chart's box; "4.1" only in body text further down the page.
const WORDS = [word("8.0", 0.3, 0.2), word("4.1", 0.3, 0.8)]
let n = 0
const ctx = () => ({ itemVersionId: "itv_x", bbox: BBOX, words: WORDS, nextSeriesId: () => `ser_01ARZ3NDEKTSV4RRFFQ69G5F${String(10 + (n++ % 80))}` as Id<"ser"> })
const PROV = { method: "vlm" as const, callId: "ldg_1", ruleId: "extract-chart-series-fixture", modelActual: "google/gemini-2.5-flash-lite" }

describe("extraction/provenance", () => {
  it("extraction: model-inferred values are interpolated with error_basis model_estimate and the run summary's error_abs; a printed label inside the bbox makes them labelled", () => {
    const chart = chartFromModelInput({ shape: "line", input: INPUT }, ctx(), { errorBound: { errorAbs: 15.4, calibCount: 19 }, minCalibCharts: 10, prov: PROV })
    const obs = chart.series[0].observations
    expect(chart.chartType).toBe("line")
    expect(chart.extractionMethod).toBe("vlm")
    expect(obs.map((o) => [o.y, o.status, o.error_basis, o.error_abs, o.textLayer])).toEqual([
      [4.7, "interpolated", "model_estimate", 15.4, null],
      [8, "labelled", null, null, "match"],
      // claimed as a label by the model, but the number is printed outside the chart's box
      [4.1, "interpolated", "model_estimate", 15.4, "mismatch"],
    ])
    expect(obs[0].prov).toEqual(PROV)

    // a shape under CS_ERROR_ABS_MIN_CHARTS calib charts gets no error_abs; nor does a run summary with no entry for it
    for (const errorBound of [{ errorAbs: 3, calibCount: 9 }, undefined]) {
      const thin = chartFromModelInput({ shape: "line", input: INPUT }, ctx(), { errorBound, minCalibCharts: 10, prov: PROV })
      expect(thin.series[0].observations.map((o) => [o.status, o.error_abs])).toEqual([
        ["interpolated", null], ["labelled", null], ["interpolated", null],
      ])
    }
  })

  it("extraction: pie, dual-axis and stacked helper inputs map to canonical axes, marks, units and stacking, and a missing value stays unresolved", () => {
    const basis = { errorBound: { errorAbs: 2, calibCount: 12 }, minCalibCharts: 10, prov: PROV }
    const pie = chartFromModelInput({ shape: "pie", input: parseChartInput("pie", {
      title: "Allocation", unit: "%", slices: [{ label: "Equities", value: 60, labelled: true }, { label: "Bonds", value: 40 }],
    }) }, ctx(), basis)
    expect(pie.axes.map((a) => [a.id, a.scale, a.label, a.unit?.kind ?? null])).toEqual([["x", "categorical", "", null], ["y_left", "linear", "Allocation", "percent"]])
    expect(pie.series[0]).toMatchObject({ name: "Allocation", mark: "bar", unit: { symbol: "%", kind: "percent" } })
    expect(pie.series[0].observations.map((o) => [o.x.label, o.textLayer])).toEqual([["Equities", "mismatch"], ["Bonds", null]])

    const dual = chartFromModelInput({ shape: "dual_axis", input: parseChartInput("dual_axis", {
      title: "Yield and spread", xAxis: { label: "Month", scale: "date" }, yAxisLeft: { label: "Yield", unit: "bp", scale: "log" }, yAxisRight: { label: "Spread" },
      series: [
        { name: "10Y", axis: "left", mark: "line", x: ["Jan", "Feb"], y: [4.1, null] },
        { name: "IG OAS", axis: "right", mark: "bar", x: ["Jan", "Feb"], y: [110, 105], unit: "bp" },
      ],
    }) }, ctx(), basis)
    expect(dual.axes.map((a) => [a.id, a.scale, a.unit?.kind ?? null])).toEqual([["x", "time", null], ["y_left", "log", "other"], ["y_right", "linear", null]])
    expect(dual.series.map((s) => [s.axisId, s.mark, s.unit?.kind ?? null])).toEqual([["y_left", "line", null], ["y_right", "bar", "other"]])
    expect(dual.series[0].observations.map((o) => [o.x.kind, o.x.label, o.status, o.error_abs])).toEqual([["category", "Jan", "interpolated", 2], ["category", "Feb", "unresolved", null]])
    expect(dual.stacking).toBe("none")

    const stackedBar = chartFromModelInput({ shape: "stacked_bar", input: parseChartInput("stacked_bar", {
      title: "Mix", xAxis: { label: "Q" }, yAxis: { label: "USD" }, series: [{ name: "Core", x: ["Q1"], y: [10] }],
    }) }, ctx(), basis)
    expect([stackedBar.stacking, stackedBar.series[0].mark]).toEqual(["stacked", "bar"])
    const area = (stacked: boolean) => chartFromModelInput({ shape: "area", input: parseChartInput("area", {
      title: "Reserves", xAxis: { label: "Year" }, yAxis: { label: "Bn" }, stacked, series: [{ name: "FX", x: [2021], y: [100] }],
    }) }, ctx(), basis)
    expect([area(true).stacking, area(false).stacking, area(true).series[0].mark]).toEqual(["stacked", "none", "area"])
  })
})
