import { describe, expect, it } from "vitest"

import type { CanonicalItem } from "../../../core/domain/canonical/page.schema"
import { PlotlyAllowlistError, validatePlotlyFigure } from "../../../core/domain/charts/allowlist"
import { sanitizeChartString } from "../../../core/domain/charts/escape"
import {
  buildPlotFigure,
  buildRedrawReleaseCounts,
  canonicalChartToRedraw,
} from "../../../core/domain/charts/helpers"

describe("charts/edge-cases", () => {
  it("sanitizes control characters and avoids splitting trailing HTML entities", () => {
    expect(sanitizeChartString("Line\x00\x07\x7fTitle")).toBe("Line Title")
    const truncated = sanitizeChartString(`${"a".repeat(118)}<script>`, 120)
    expect(truncated.length).toBeLessThanOrEqual(120)
    expect(truncated.endsWith("&")).toBe(false)
    expect(truncated.includes("<")).toBe(false)
  })

  it("rejects malformed allowlist structures across figure, trace, marker, line, axis and layout", () => {
    const badInputs: unknown[] = [
      null,
      { data: [], layout: {} },
      { data: ["not-an-object"], layout: {} },
      { data: [{ type: "choropleth" }], layout: {} },
      { data: [{ type: "scatter", unknownKey: 1 }], layout: {} },
      { data: [{ type: "scatter", line: "bad" }], layout: {} },
      { data: [{ type: "scatter", marker: "bad" }], layout: {} },
      { data: [{ type: "scatter", marker: { line: "bad" } }], layout: {} },
      { data: [{ type: "scatter" }], layout: "bad" },
      { data: [{ type: "scatter" }], layout: { title: "bad" } },
      { data: [{ type: "scatter" }], layout: { xaxis: "bad" } },
      { data: [{ type: "scatter" }], layout: { xaxis: { title: "bad" } } },
      { data: [{ type: "scatter" }], layout: { margin: "bad" } },
      { data: [{ type: "scatter" }], layout: { legend: "bad" } },
      { data: [{ type: "scatter" }], layout: { extraLayoutKey: 1 } },
    ]
    for (const bad of badInputs) {
      expect(() => validatePlotlyFigure(bad)).toThrow(PlotlyAllowlistError)
    }

    const validWithLegend = validatePlotlyFigure({
      data: [{ type: "scatter", mode: "lines", x: [1], y: [2], line: { color: "#111", width: 2 }, marker: { color: "#111", line: { color: "#111", width: 1 } } }],
      layout: { title: { text: "Ok" }, xaxis: { title: { text: "X" } }, margin: { t: 10 }, legend: { orientation: "h" } },
    })
    expect(validWithLegend.data).toHaveLength(1)
  })

  it("handles horizontal bars, non-stacked area, combo without right axis, and canonical failure reasons", () => {
    const hBar = buildPlotFigure("bar", {
      title: "Horizontal",
      orientation: "horizontal",
      xAxis: { label: "Value" },
      yAxis: { label: "Category" },
      series: [{ name: "S", x: ["A", "B"], y: [1, 2], labelledIndices: [0] }],
    })
    expect(hBar.data[0].orientation).toBe("h")

    const hStacked = buildPlotFigure("stacked_bar", {
      title: "H Stacked",
      orientation: "horizontal",
      xAxis: { label: "Value" },
      yAxis: { label: "Cat" },
      series: [{ name: "S", x: ["A"], y: [5] }],
    })
    expect(hStacked.data[0].orientation).toBe("h")

    const flatArea = buildPlotFigure("area", {
      title: "Flat Area",
      stacked: false,
      xAxis: { label: "T" },
      yAxis: { label: "V" },
      series: [{ name: "A", x: [1, 2], y: [3, 4] }],
    })
    expect(flatArea.data[0].fill).toBe("tozeroy")

    const singleAxisCombo = buildPlotFigure("combo", {
      title: "Single Axis Combo",
      xAxis: { label: "T" },
      yAxisLeft: { label: "V" },
      series: [
        { name: "B", mark: "bar", x: ["Q1"], y: [10] },
        { name: "A", mark: "area", x: ["Q1"], y: [5] },
      ],
    })
    expect(singleAxisCombo.layout.yaxis2).toBeUndefined()

    const tableItem: CanonicalItem = {
      itemId: "itm_01J0000000000000000000099",
      itemVersionId: "itv_01J0000000000000000000099",
      pageNo: 1,
      ordinal: 0,
      kind: "table",
      bbox: { x: 0, y: 0, w: 1, h: 1 },
      title: "Table",
      titlePrinted: true,
      summary: "sum",
      searchText: "table",
      cropIsPageFallback: false,
      extractionMethod: "text_layer",
      extractionStatus: "complete",
      injectionSuspect: false,
      footnotes: [],
      warnings: [],
    }
    expect(canonicalChartToRedraw(tableItem, { cropUrl: "/v1/items/itm_1/crop" }).redrawReason).toBe("no_chart_data")

    const emptyChart: CanonicalItem = {
      ...tableItem,
      kind: "chart",
      chart: { chartType: "line", panelCount: 1, extractionMethod: "vlm", axes: [], series: [] },
    }
    expect(canonicalChartToRedraw(emptyChart, { cropUrl: "/v1/items/itm_1/crop" }).redrawReason).toBe("invalid_tool_input")

    const badChart: CanonicalItem = {
      ...tableItem,
      kind: "chart",
      chart: {
        chartType: "line",
        panelCount: 1,
        extractionMethod: "vlm",
        axes: [],
        series: [{ id: "ser_01J0000000000000000000099", ordinal: 0, name: "Empty", axisId: "y", panel: 0, mark: "line", observations: [] }],
      },
    }
    expect(canonicalChartToRedraw(badChart, { cropUrl: "/v1/items/itm_1/crop" }).redrawReason).toBe("invalid_tool_input")

    const counts = buildRedrawReleaseCounts([{ shape: null, hasRedraw: false, reason: null }])
    expect(counts.nullByReason).toEqual({ unknown: 1 })
  })

  it("maps canonical pie, scatter, dual_axis, combo, and area items through canonicalChartToRedraw", () => {
    const base: Omit<CanonicalItem, "chart"> = {
      itemId: "itm_01J0000000000000000000088", itemVersionId: "itv_01J0000000000000000000088",
      pageNo: 1, ordinal: 0, kind: "chart", bbox: { x: 0, y: 0, w: 1, h: 1 },
      title: "   ", titlePrinted: true, summary: "s", searchText: "s",
      cropIsPageFallback: false, extractionMethod: "vlm", extractionStatus: "complete",
      injectionSuspect: false, footnotes: [], warnings: [],
    }
    const crop = { cropUrl: "/v1/items/itm_01J0000000000000000000088/crop" }

    const pie = canonicalChartToRedraw({
      ...base,
      chart: {
        chartType: "pie", panelCount: 1, extractionMethod: "vlm",
        axes: [{ id: "y0", role: "y_left", panel: 0, scale: "linear", label: " ", unit: { symbol: "%", scale: 1, kind: "percent" }, ticks: [] }],
        series: [{ id: "ser_01J0000000000000000000088", ordinal: 0, name: "Mix", axisId: "y0", panel: 0, mark: "bar", observations: [
          { id: "o1", x: { kind: "category", value: "A" }, y: 60, status: "labelled", axisId: "y0" },
          { id: "o2", x: { kind: "category", value: "B", label: "B" }, y: null, status: "interpolated", axisId: "y0" },
        ] }],
      },
    }, crop)
    expect(pie.redraw?.data[0].type).toBe("pie")

    const scatter = canonicalChartToRedraw({
      ...base,
      chart: {
        chartType: "scatter", panelCount: 1, extractionMethod: "vlm", axes: [],
        series: [{ id: "ser_01J0000000000000000000089", ordinal: 0, name: "Pts", axisId: "y0", panel: 0, mark: "scatter", observations: [
          { id: "o1", x: { kind: "number", value: 1 }, y: 2, status: "labelled", axisId: "y0" },
          { id: "o2", x: { kind: "category", value: "3.5" }, y: 4, status: "interpolated", axisId: "y0" },
          { id: "o3", x: { kind: "category", value: "nan" }, y: 5, status: "unresolved", axisId: "y0" },
        ] }],
      },
    }, crop)
    expect(scatter.redraw?.data[0].mode).toBe("markers")

    const dual = canonicalChartToRedraw({
      ...base,
      chart: {
        chartType: "dual_axis", panelCount: 1, extractionMethod: "vlm",
        axes: [{ id: "x0", role: "x", panel: 0, scale: "categorical", label: "Q", unit: null, ticks: [] }, { id: "y0", role: "y_left", panel: 0, scale: "linear", label: "L", unit: null, ticks: [] }],
        series: [
          { id: "ser_01J0000000000000000000090", ordinal: 0, name: "Bar", axisId: "y0", panel: 0, mark: "bar", observations: [{ id: "o1", x: { kind: "category", value: "Q1" }, y: 10, status: "labelled", axisId: "y0" }] },
          { id: "ser_01J0000000000000000000091", ordinal: 1, name: "Line", axisId: "y0", panel: 0, mark: "line", observations: [{ id: "o2", x: { kind: "category", value: "Q1" }, y: 5, status: "interpolated", axisId: "y0" }] },
        ],
      },
    }, crop)
    expect(dual.redraw?.data).toHaveLength(2)

    const combo = canonicalChartToRedraw({
      ...base,
      chart: {
        chartType: "combo", panelCount: 1, extractionMethod: "vlm",
        axes: [{ id: "y0", role: "y_left", panel: 0, scale: "linear", label: "L", unit: null, ticks: [] }, { id: "y1", role: "y_right", panel: 0, scale: "linear", label: "R", unit: null, ticks: [] }],
        series: [
          { id: "ser_01J0000000000000000000092", ordinal: 0, name: "B", axisId: "y0", panel: 0, mark: "bar", observations: [{ id: "o1", x: { kind: "category", value: "Q1" }, y: 1, status: "labelled", axisId: "y0" }] },
          { id: "ser_01J0000000000000000000093", ordinal: 1, name: "A", axisId: "y1", panel: 0, mark: "area", observations: [{ id: "o2", x: { kind: "category", value: "Q1" }, y: 2, status: "labelled", axisId: "y1" }] },
          { id: "ser_01J0000000000000000000094", ordinal: 2, name: "L", axisId: "y0", panel: 0, mark: "line", observations: [{ id: "o3", x: { kind: "category", value: "Q1" }, y: 3, status: "labelled", axisId: "y0" }] },
        ],
      },
    }, crop)
    expect(combo.redraw?.layout.yaxis2).toBeDefined()

    const area = canonicalChartToRedraw({
      ...base,
      chart: {
        chartType: "area", panelCount: 1, stacking: "stacked", extractionMethod: "vlm", axes: [],
        series: [{ id: "ser_01J0000000000000000000095", ordinal: 0, name: "Ar", axisId: "y0", panel: 0, mark: "area", observations: [{ id: "o1", x: { kind: "category", value: "Q1" }, y: 4, status: "labelled", axisId: "y0" }] }],
      },
    }, crop)
    expect(area.redraw?.data[0].stackgroup).toBe("one")
  })
})
