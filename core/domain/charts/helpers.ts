import type { CanonicalAxis, CanonicalItem, CanonicalSeries } from "../canonical/page.schema"
import { validatePlotlyFigure } from "./allowlist"
import { sanitizeChartString } from "./escape"
import {
  CHART_INPUT_SCHEMAS, CHART_SHAPES, type ChartInputMap, type ChartShape, type PlotHelper, type PlotlyFigure,
} from "./inputs"

const SERIES_PALETTE = ["#1f5c8c", "#c45a28", "#2a7f62", "#7b4b94", "#b58900", "#4c78a8", "#d1495b", "#5c6b73"] as const
const DEFAULT_MARGIN = { t: 48, r: 48, b: 56, l: 64 } as const
const LINES_MARKERS_MODE = "lines+markers"
const DEFAULT_HOVER_TEMPLATE = "%{x}: %{y} %{text}"
const ESTIMATED_TAG = "(estimated)"
const colorForSeries = (idx: number): string => SERIES_PALETTE[idx % SERIES_PALETTE.length]

function formatAxisTitle(axis: { readonly label: string; readonly unit?: string | null }): string {
  const label = sanitizeChartString(axis.label)
  const rawUnit = axis.unit ?? ""
  const unit = rawUnit.length > 0 ? sanitizeChartString(rawUnit) : ""
  return unit.length > 0 ? sanitizeChartString(`${axis.label} (${rawUnit})`) : label
}

const buildAxisLayout = (
  axis: { readonly label: string; readonly unit?: string | null; readonly scale?: "linear" | "log" | "category" | "date" },
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({ title: { text: formatAxisTitle(axis) }, ...(axis.scale ? { type: axis.scale } : {}), automargin: true, ...extra })

const sanitizeXValues = (xs: readonly (string | number | null)[]): readonly (string | number | null)[] =>
  xs.map((v) => (typeof v === "string" ? sanitizeChartString(v) : v))

function formatPointText(baseLabel: string, isLabelled: boolean): string {
  if (isLabelled) return baseLabel
  return baseLabel.length > 0 ? `${baseLabel} ${ESTIMATED_TAG}` : ESTIMATED_TAG
}

function buildPointMarkers(opts: {
  readonly count: number; readonly labelledIndices?: readonly number[]; readonly color: string; readonly pointLabels?: readonly (string | null)[]
}) {
  const labelledSet = new Set(opts.labelledIndices ?? [])
  const symbols: string[] = []
  const text: string[] = []
  for (let i = 0; i < opts.count; i += 1) {
    const isLabelled = labelledSet.has(i)
    symbols.push(isLabelled ? "circle" : "circle-open")
    const raw = opts.pointLabels?.[i]
    text.push(formatPointText(raw ? sanitizeChartString(raw) : "", isLabelled))
  }
  return { marker: { color: opts.color, size: 7, symbol: symbols, line: { color: opts.color, width: 2 } }, text }
}

function buildBarMarkers(count: number, labelledIndices: readonly number[] | undefined, color: string) {
  const labelledSet = new Set(labelledIndices ?? [])
  return {
    marker: { color: Array.from({ length: count }, (_, i) => (labelledSet.has(i) ? color : "rgba(0,0,0,0)")), line: { color, width: 2 } },
    text: Array.from({ length: count }, (_, i) => (labelledSet.has(i) ? "" : ESTIMATED_TAG)),
  }
}

const makeBaseLayout = (title: string, extra: Record<string, unknown>): Record<string, unknown> => ({
  title: { text: sanitizeChartString(title) }, margin: { ...DEFAULT_MARGIN }, showlegend: true, hovermode: "closest", ...extra,
})

interface TraceSeriesSpec {
  readonly name: string; readonly x: readonly (string | number | null)[]; readonly y: readonly (number | null)[]
  readonly labelledIndices?: readonly number[]; readonly pointLabels?: readonly (string | null)[]
  readonly mark: "line" | "bar" | "area" | "scatter"; readonly yaxis?: "y" | "y2"; readonly stacked?: boolean; readonly horizontal?: boolean
}

function buildBarTrace(opts: { readonly s: TraceSeriesSpec; readonly color: string; readonly name: string; readonly xVals: readonly (string | number | null)[] }) {
  const { s, color, name, xVals } = opts
  const { marker, text } = buildBarMarkers(s.x.length, s.labelledIndices, color)
  return {
    type: "bar", name, x: s.horizontal ? s.y : xVals, y: s.horizontal ? xVals : s.y,
    ...(s.horizontal ? { orientation: "h" } : {}), ...(s.yaxis ? { yaxis: s.yaxis } : {}),
    marker, text, hovertemplate: DEFAULT_HOVER_TEMPLATE,
  }
}

function buildScatterTrace(opts: { readonly s: TraceSeriesSpec; readonly color: string; readonly name: string; readonly xVals: readonly (string | number | null)[] }) {
  const { s, color, name, xVals } = opts
  const { marker, text } = buildPointMarkers({ count: s.x.length, labelledIndices: s.labelledIndices, color, pointLabels: s.pointLabels })
  const isScatter = s.mark === "scatter"
  const fillProp = s.mark === "area" ? { fill: s.stacked ? "tonexty" : "tozeroy", ...(s.stacked ? { stackgroup: "one" } : {}) } : {}
  return {
    type: "scatter", mode: isScatter ? "markers" : LINES_MARKERS_MODE, name, x: xVals, y: s.y,
    ...(s.yaxis ? { yaxis: s.yaxis } : {}), ...fillProp, ...(isScatter ? {} : { line: { color, width: 2 } }),
    marker, text, hovertemplate: isScatter ? "%{x}, %{y} %{text}" : DEFAULT_HOVER_TEMPLATE,
  }
}

function buildSeriesTrace(s: TraceSeriesSpec, idx: number): Record<string, unknown> {
  const opts = { s, color: colorForSeries(idx), name: sanitizeChartString(s.name), xVals: sanitizeXValues(s.x) }
  return s.mark === "bar" ? buildBarTrace(opts) : buildScatterTrace(opts)
}

const buildCartesian = (title: string, traces: readonly Record<string, unknown>[], layoutExtra: Record<string, unknown>): PlotlyFigure =>
  validatePlotlyFigure({ data: traces, layout: makeBaseLayout(title, layoutExtra) })

export const PLOT_HELPERS: { readonly [S in ChartShape]: PlotHelper<S, ChartInputMap[S]> } = {
  line: {
    shape: "line", input: CHART_INPUT_SCHEMAS.line,
    build(raw) { const i = CHART_INPUT_SCHEMAS.line.parse(raw); return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: "line" }, idx)), { xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxis) }) },
  },
  bar: {
    shape: "bar", input: CHART_INPUT_SCHEMAS.bar,
    build(raw) { const i = CHART_INPUT_SCHEMAS.bar.parse(raw); const horizontal = i.orientation === "horizontal"; return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: "bar", horizontal }, idx)), { barmode: "group", xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxis) }) },
  },
  stacked_bar: {
    shape: "stacked_bar", input: CHART_INPUT_SCHEMAS.stacked_bar,
    build(raw) { const i = CHART_INPUT_SCHEMAS.stacked_bar.parse(raw); const horizontal = i.orientation === "horizontal"; return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: "bar", horizontal }, idx)), { barmode: "stack", xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxis) }) },
  },
  area: {
    shape: "area", input: CHART_INPUT_SCHEMAS.area,
    build(raw) { const i = CHART_INPUT_SCHEMAS.area.parse(raw); return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: "area", stacked: i.stacked }, idx)), { xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxis) }) },
  },
  scatter: {
    shape: "scatter", input: CHART_INPUT_SCHEMAS.scatter,
    build(raw) { const i = CHART_INPUT_SCHEMAS.scatter.parse(raw); return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: "scatter" }, idx)), { xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxis) }) },
  },
  pie: {
    shape: "pie", input: CHART_INPUT_SCHEMAS.pie,
    build(raw) {
      const i = CHART_INPUT_SCHEMAS.pie.parse(raw)
      return validatePlotlyFigure({
        data: [{
          type: "pie", labels: i.slices.map((s) => sanitizeChartString(s.label)), values: i.slices.map((s) => s.value ?? 0),
          marker: { colors: i.slices.map((s, idx) => (s.labelled === true ? colorForSeries(idx) : "rgba(0,0,0,0)")), line: { color: "#1f5c8c", width: 2 } },
          text: i.slices.map((s) => (s.labelled === true ? "" : ESTIMATED_TAG)), hovertemplate: "%{label}: %{value} %{text}",
        }],
        layout: makeBaseLayout(i.title, {}),
      })
    },
  },
  dual_axis: {
    shape: "dual_axis", input: CHART_INPUT_SCHEMAS.dual_axis,
    build(raw) {
      const i = CHART_INPUT_SCHEMAS.dual_axis.parse(raw)
      return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: s.mark ?? "line", yaxis: s.axis === "right" ? "y2" : "y" }, idx)), { xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxisLeft), yaxis2: buildAxisLayout(i.yAxisRight, { overlaying: "y", side: "right" }) })
    },
  },
  combo: {
    shape: "combo", input: CHART_INPUT_SCHEMAS.combo,
    build(raw) {
      const i = CHART_INPUT_SCHEMAS.combo.parse(raw)
      return buildCartesian(i.title, i.series.map((s, idx) => buildSeriesTrace({ ...s, mark: s.mark, yaxis: s.axis === "right" ? "y2" : "y" }, idx)), { xaxis: buildAxisLayout(i.xAxis), yaxis: buildAxisLayout(i.yAxisLeft), ...(i.yAxisRight ? { yaxis2: buildAxisLayout(i.yAxisRight, { overlaying: "y", side: "right" }) } : {}) })
    },
  },
}

const SUPPORTED_SHAPE_SET: ReadonlySet<string> = new Set(CHART_SHAPES)
export const isSupportedChartShape = (shape: string): shape is ChartShape => SUPPORTED_SHAPE_SET.has(shape)

export function buildPlotFigure(shape: ChartShape, rawInput: unknown): PlotlyFigure {
  const helper = PLOT_HELPERS[shape] as PlotHelper<ChartShape, unknown>
  return helper.build(helper.input.parse(rawInput))
}

export type RedrawNullReason = "no_helper_for_shape" | "invalid_tool_input" | "no_chart_data"
export interface ChartRedrawResult {
  readonly approximate: true; readonly cropUrl: string; readonly shape: ChartShape | null
  readonly redraw: PlotlyFigure | null; readonly redrawReason: RedrawNullReason | null
}

const SCALE_MAP: Readonly<Record<CanonicalAxis["scale"], "linear" | "log" | "category" | "date">> = {
  linear: "linear", inverted: "linear", log: "log", categorical: "category", time: "date",
}
const mapCanonicalAxis = (axis: CanonicalAxis | undefined, fallback: string) =>
  axis ? { label: axis.label.trim() || fallback, unit: axis.unit?.symbol ?? null, scale: SCALE_MAP[axis.scale] } : { label: fallback }
const labelledIndicesOf = (s: CanonicalSeries): number[] => s.observations.flatMap((o, i) => (o.status === "labelled" ? [i] : []))
function toNumericX(v: string | number): number | null {
  if (typeof v === "number") return v
  const parsed = Number(v)
  return Number.isFinite(parsed) ? parsed : null
}
function mapComboMark(m: CanonicalSeries["mark"]): "bar" | "area" | "line" {
  if (m === "bar") return "bar"
  if (m === "area") return "area"
  return "line"
}
const toBaseXySeries = (s: CanonicalSeries) => ({ name: s.name, x: s.observations.map((o) => o.x.label ?? o.x.value), y: s.observations.map((o) => o.y), unit: s.unit?.symbol ?? null, labelledIndices: labelledIndicesOf(s) })

function buildHelperInputFromCanonical(shape: ChartShape, item: CanonicalItem): unknown {
  const chart = item.chart
  if (!chart || chart.series.length === 0) return null
  const title = item.title.trim() || "Untitled Chart"
  const xAxis = mapCanonicalAxis(chart.axes.find((a) => a.role === "x"), "X")
  const yLeft = mapCanonicalAxis(chart.axes.find((a) => a.role === "y_left"), "Y")
  const yRightAxis = chart.axes.find((a) => a.role === "y_right")
  const yRight = yRightAxis ? mapCanonicalAxis(yRightAxis, "Right Y") : undefined
  if (shape === "pie") {
    const first = chart.series[0]
    return { title, unit: first.unit?.symbol ?? yLeft.unit ?? null, slices: first.observations.map((o) => ({ label: o.x.label ?? String(o.x.value), value: o.y, labelled: o.status === "labelled" })) }
  }
  if (shape === "scatter") {
    return { title, xAxis, yAxis: yLeft, series: chart.series.map((s) => ({ name: s.name, x: s.observations.map((o) => toNumericX(o.x.value)), y: s.observations.map((o) => o.y), unit: s.unit?.symbol ?? null, labelledIndices: labelledIndicesOf(s) })) }
  }
  if (shape === "dual_axis") {
    return { title, xAxis, yAxisLeft: yLeft, yAxisRight: yRight ?? { label: "Secondary Y" }, series: chart.series.map((s) => ({ ...toBaseXySeries(s), axis: s.axisId === yRightAxis?.id ? "right" : "left", mark: s.mark === "bar" ? "bar" : "line" })) }
  }
  if (shape === "combo") {
    return { title, xAxis, yAxisLeft: yLeft, ...(yRight ? { yAxisRight: yRight } : {}), series: chart.series.map((s) => ({ ...toBaseXySeries(s), mark: mapComboMark(s.mark), axis: s.axisId === yRightAxis?.id ? "right" : "left" })) }
  }
  const series = chart.series.map(toBaseXySeries)
  return shape === "area" ? { title, xAxis, yAxis: yLeft, stacked: chart.stacking === "stacked", series } : { title, xAxis, yAxis: yLeft, series }
}

export function canonicalChartToRedraw(item: CanonicalItem, options: { readonly cropUrl: string }): ChartRedrawResult {
  if (item.kind !== "chart" || !item.chart) return { approximate: true, cropUrl: options.cropUrl, shape: null, redraw: null, redrawReason: "no_chart_data" }
  const rawShape = item.chart.chartType
  if (!isSupportedChartShape(rawShape)) return { approximate: true, cropUrl: options.cropUrl, shape: null, redraw: null, redrawReason: "no_helper_for_shape" }
  const input = buildHelperInputFromCanonical(rawShape, item)
  if (!input) return { approximate: true, cropUrl: options.cropUrl, shape: rawShape, redraw: null, redrawReason: "invalid_tool_input" }
  try {
    return { approximate: true, cropUrl: options.cropUrl, shape: rawShape, redraw: buildPlotFigure(rawShape, input), redrawReason: null }
  } catch {
    return { approximate: true, cropUrl: options.cropUrl, shape: rawShape, redraw: null, redrawReason: "invalid_tool_input" }
  }
}

export interface RedrawReleaseOutcome { readonly shape: string | null; readonly hasRedraw: boolean; readonly reason: RedrawNullReason | null }
export interface RedrawReleaseCounts {
  readonly totalCharts: number; readonly redrawCount: number; readonly redrawNullCount: number
  readonly byShape: Readonly<Record<ChartShape, number>>; readonly nullByReason: Readonly<Record<string, number>>
}

export function buildRedrawReleaseCounts(outcomes: readonly RedrawReleaseOutcome[]): RedrawReleaseCounts {
  const byShape: Record<ChartShape, number> = { line: 0, bar: 0, stacked_bar: 0, area: 0, scatter: 0, pie: 0, dual_axis: 0, combo: 0 }
  const nullByReason: Record<string, number> = {}
  let redrawCount = 0
  let redrawNullCount = 0
  for (const entry of outcomes) {
    if (entry.hasRedraw && entry.shape && isSupportedChartShape(entry.shape)) {
      redrawCount += 1
      byShape[entry.shape] += 1
    } else {
      redrawNullCount += 1
      const key = entry.reason ?? "unknown"
      nullByReason[key] = (nullByReason[key] ?? 0) + 1
    }
  }
  return { totalCharts: outcomes.length, redrawCount, redrawNullCount, byShape, nullByReason }
}
