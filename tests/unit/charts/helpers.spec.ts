import { describe, expect, it } from "vitest"

import {
  buildPlotFigure,
  canonicalChartToRedraw,
  PLOT_HELPERS,
} from "../../../core/domain/charts/helpers"
import { CHART_SHAPES, type ChartInputMap, type ChartShape } from "../../../core/domain/charts/inputs"
import type { CanonicalItem } from "../../../core/domain/canonical/page.schema"

const SAMPLE_INPUTS: ChartInputMap = {
  line: {
    title: "Policy Rate Trajectory",
    xAxis: { label: "Year", scale: "date" },
    yAxis: { label: "Rate", unit: "%", scale: "linear" },
    series: [
      { name: "Policy Rate", x: ["2023", "2024", "2025"], y: [2.5, 4.25, 3.75], labelledIndices: [0, 2] },
    ],
  },
  bar: {
    title: "GDP Growth",
    xAxis: { label: "Region", scale: "category" },
    yAxis: { label: "Growth", unit: "%", scale: "linear" },
    series: [{ name: "2025", x: ["US", "EA", "UK"], y: [2.1, 0.8, 1.1], labelledIndices: [0, 1] }],
  },
  stacked_bar: {
    title: "Revenue Breakdown",
    xAxis: { label: "Quarter", scale: "category" },
    yAxis: { label: "USD", unit: "$M", scale: "linear" },
    series: [
      { name: "Core", x: ["Q1", "Q2"], y: [10, 12], labelledIndices: [0] },
      { name: "Other", x: ["Q1", "Q2"], y: [3, 4], labelledIndices: [0, 1] },
    ],
  },
  area: {
    title: "Reserves",
    xAxis: { label: "Year", scale: "linear" },
    yAxis: { label: "Billions", unit: "USD bn", scale: "linear" },
    stacked: true,
    series: [{ name: "FX", x: [2021, 2022, 2023], y: [100, 110, 118], labelledIndices: [0] }],
  },
  scatter: {
    title: "Inflation vs Unemployment",
    xAxis: { label: "Unemployment", unit: "%", scale: "linear" },
    yAxis: { label: "Inflation", unit: "%", scale: "linear" },
    series: [{ name: "OECD", x: [3.5, 4.2, 5.0], y: [2.8, 2.1, 1.7], pointLabels: ["A", "B", "C"], labelledIndices: [1] }],
  },
  pie: {
    title: "Asset Allocation",
    unit: "%",
    slices: [
      { label: "Equities", value: 55, labelled: true },
      { label: "Bonds", value: 35, labelled: false },
      { label: "Cash", value: 10, labelled: true },
    ],
  },
  dual_axis: {
    title: "Yield and Spread",
    xAxis: { label: "Month", scale: "category" },
    yAxisLeft: { label: "Yield", unit: "%", scale: "linear" },
    yAxisRight: { label: "Spread", unit: "bp", scale: "linear" },
    series: [
      { name: "10Y Yield", axis: "left", mark: "line", x: ["Jan", "Feb", "Mar"], y: [4.1, 4.3, 4.2], labelledIndices: [0] },
      { name: "HY Spread", axis: "right", mark: "bar", x: ["Jan", "Feb", "Mar"], y: [110, 105, 112], labelledIndices: [2] },
    ],
  },
  combo: {
    title: "Volume and Margin",
    xAxis: { label: "Year", scale: "category" },
    yAxisLeft: { label: "Volume", unit: "k", scale: "linear" },
    yAxisRight: { label: "Margin", unit: "%", scale: "linear" },
    series: [
      { name: "Volume", mark: "bar", axis: "left", x: ["2022", "2023", "2024"], y: [50, 62, 70], labelledIndices: [0, 1, 2] },
      { name: "Margin", mark: "line", axis: "right", x: ["2022", "2023", "2024"], y: [18.5, 19.2, 20.1], labelledIndices: [0] },
    ],
  },
}

function markForShape(chartType: ChartShape | "other"): "bar" | "area" | "scatter" | "line" {
  if (chartType === "bar" || chartType === "stacked_bar" || chartType === "combo") return "bar"
  if (chartType === "area") return "area"
  if (chartType === "scatter") return "scatter"
  return "line"
}

function makeDualSeries(isDual: boolean): CanonicalItem["chart"] extends infer C ? (C extends { series: infer S } ? S : never) : never {
  if (!isDual) return []
  return [
    {
      id: "ser_01J0000000000000000000011",
      ordinal: 1,
      name: "Series B",
      axisId: "y_right",
      panel: 0,
      mark: "line",
      observations: [
        {
          id: "obs.2",
          x: { kind: "category", value: "A", label: "A" },
          y: 100,
          status: "interpolated",
          error_abs: 2,
          error_basis: "model_estimate",
          axisId: "y_right",
          bbox: { x: 0.2, y: 0.25, w: 0.05, h: 0.05 },
          prov: { method: "vlm", callId: "ldg_01J0000000000000000000001", ruleId: "r1", modelActual: "m1" },
        },
      ],
    },
  ]
}

function makeCanonicalChart(chartType: ChartShape | "other"): CanonicalItem {
  const isScatter = chartType === "scatter"
  const isDual = chartType === "dual_axis" || chartType === "combo"
  const rightAxes = isDual
    ? [{ id: "y_right", role: "y_right" as const, panel: 0, scale: "linear" as const, label: "Right", unit: { symbol: "bp", scale: 1 as const, kind: "bp" as const }, ticks: [] }]
    : []
  return {
    itemId: "itm_01J0000000000000000000010",
    itemVersionId: "itv_01J0000000000000000000010",
    pageNo: 2,
    ordinal: 0,
    kind: "chart",
    bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
    title: `Chart ${chartType}`,
    titlePrinted: true,
    caption: "Figure 1",
    figureLabel: "Figure 1",
    parentFigureTitle: null,
    panelLabel: null,
    sourceLine: "Source: Central Bank.",
    footnotes: [],
    summary: "Chart summary",
    searchText: "chart summary",
    cropSha256: "6666666666666666666666666666666666666666666666666666666666666666",
    cropIsPageFallback: false,
    extractionMethod: "vlm",
    extractionStatus: "complete",
    confidence: "low",
    provenanceBadge: "mixed",
    injectionSuspect: false,
    warnings: [],
    chart: {
      chartType,
      panelCount: 1,
      stacking: chartType === "stacked_bar" ? "stacked" : "none",
      xKind: isScatter ? "numeric" : "category",
      extractionMethod: "vlm",
      precisionNote: "Approximate",
      axes: [
        { id: "x0", role: "x", panel: 0, scale: isScatter ? "linear" : "categorical", label: "X", unit: null, ticks: [] },
        { id: "y_left", role: "y_left", panel: 0, scale: "linear", label: "Left", unit: { symbol: "%", scale: 1, kind: "percent" }, ticks: [] },
        ...rightAxes,
      ],
      series: [
        {
          id: "ser_01J0000000000000000000010",
          ordinal: 0,
          name: "Series A",
          axisId: "y_left",
          panel: 0,
          mark: markForShape(chartType),
          observations: [
            {
              id: "obs.0",
              x: { kind: isScatter ? "number" : "category", value: isScatter ? 1 : "A", label: isScatter ? "1" : "A" },
              y: 10,
              status: "labelled",
              axisId: "y_left",
              bbox: { x: 0.2, y: 0.2, w: 0.05, h: 0.05 },
              prov: { method: "vlm", callId: "ldg_01J0000000000000000000001", ruleId: "r1", modelActual: "m1" },
            },
            {
              id: "obs.1",
              x: { kind: isScatter ? "number" : "category", value: isScatter ? 2 : "B", label: isScatter ? "2" : "B" },
              y: 20,
              status: "interpolated",
              error_abs: 0.5,
              error_basis: "model_estimate",
              axisId: "y_left",
              bbox: { x: 0.4, y: 0.3, w: 0.05, h: 0.05 },
              prov: { method: "vlm", callId: "ldg_01J0000000000000000000001", ruleId: "r1", modelActual: "m1" },
            },
          ],
        },
        ...makeDualSeries(isDual),
      ],
    },
  }
}

describe("charts/helpers", () => {
  it("AC-74: every extracted chart gets a redraw at /plotly labelled approximate with its cropUrl, or a recorded redraw null reason, and no P2 result hides a redraw", () => {
    for (const shape of CHART_SHAPES) {
      const item = makeCanonicalChart(shape)
      const res = canonicalChartToRedraw(item, { cropUrl: `/v1/items/${item.itemId}/crop` })
      expect(res.approximate).toBe(true)
      expect(res.cropUrl).toBe(`/v1/items/${item.itemId}/crop`)
      expect(res.shape).toBe(shape)
      expect(res.redraw).not.toBeNull()
      expect(res.redrawReason).toBeNull()
      expect(res.redraw?.data.length).toBeGreaterThan(0)
    }

    const unsupported = makeCanonicalChart("other")
    const otherRes = canonicalChartToRedraw(unsupported, { cropUrl: `/v1/items/${unsupported.itemId}/crop` })
    expect(otherRes.approximate).toBe(true)
    expect(otherRes.cropUrl).toBe(`/v1/items/${unsupported.itemId}/crop`)
    expect(otherRes.redraw).toBeNull()
    expect(otherRes.redrawReason).toBe("no_helper_for_shape")
  })

  it("AC-74: the figure is built by the one helper for its shape from schema-validated input", () => {
    for (const shape of CHART_SHAPES) {
      const helper = PLOT_HELPERS[shape]
      expect(helper.shape).toBe(shape)
      const fig = buildPlotFigure(shape, SAMPLE_INPUTS[shape])
      expect(fig.data.length).toBeGreaterThan(0)
      expect(fig.layout).toBeDefined()
    }

    expect(() =>
      buildPlotFigure("line", {
        title: "Bad Line",
        xAxis: { label: "X" },
        yAxis: { label: "Y" },
        series: [{ name: "S", x: ["2023", "2024"], y: [1] }],
      }),
    ).toThrow()

    expect(() =>
      buildPlotFigure("pie", {
        title: "Empty Pie",
        slices: [],
      }),
    ).toThrow()
  })
})
