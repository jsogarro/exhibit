import type { ShapeErrorBound } from "../../ai/rule-table"
import type {
  CanonicalAxis,
  CanonicalBox,
  CanonicalChart,
  CanonicalObservation,
  CanonicalProvenance,
  CanonicalSeries,
} from "../../canonical/page.schema"
import type { ChartInputMap, ChartShape } from "../../charts/inputs"
import type { Id } from "../../ids"
import type { PageWordBox } from "../stage1/tables"
import { checkInBbox } from "../textlayer-check"

export const DEFAULT_ERROR_ABS_MIN_CHARTS = 10

export interface ChartBuildContext {
  readonly itemVersionId: string
  readonly bbox: CanonicalBox
  readonly words: readonly PageWordBox[] | null
  readonly nextSeriesId: () => Id<"ser">
}

export interface ModelEstimateBasis {
  // From the run summary the route row's gate.run names, never from the row (D113).
  readonly errorBound: ShapeErrorBound | undefined
  readonly minCalibCharts: number
  readonly prov: CanonicalProvenance
}

interface HelperSeries {
  readonly name: string
  readonly x: readonly (string | number | null)[]
  readonly y: readonly (number | null)[]
  readonly unit?: string | null
  readonly labelledIndices?: readonly number[]
  readonly axis?: "left" | "right"
  readonly mark?: "line" | "bar" | "area"
}

const SCALE: Readonly<Record<string, CanonicalAxis["scale"]>> = { linear: "linear", log: "log", category: "categorical", date: "time" }
const SHAPE_MARK: Readonly<Record<ChartShape, CanonicalSeries["mark"]>> = {
  line: "line", bar: "bar", stacked_bar: "bar", area: "area", scatter: "scatter", pie: "bar", dual_axis: "line", combo: "line",
}

function axis(id: string, role: CanonicalAxis["role"], spec: { readonly label: string; readonly unit?: string | null; readonly scale?: string } | undefined): CanonicalAxis {
  return {
    id, role, panel: 0, scale: SCALE[spec?.scale ?? "linear"] ?? "linear", label: spec?.label ?? "",
    unit: spec?.unit ? { symbol: spec.unit, scale: 1, kind: spec.unit === "%" ? "percent" : "other" } : null, ticks: [],
  }
}

// Helper input → one shape-independent view: axes and series with x, y, labelled claims.
function normalize(shape: ChartShape, input: ChartInputMap[ChartShape]): { readonly axes: CanonicalAxis[]; readonly series: readonly HelperSeries[] } {
  if (shape === "pie") {
    const pie = input as ChartInputMap["pie"]
    return {
      axes: [axis("x", "x", { label: "", scale: "category" }), axis("y_left", "y_left", { label: pie.title, unit: pie.unit })],
      series: [{
        name: pie.title, x: pie.slices.map((s) => s.label), y: pie.slices.map((s) => s.value), unit: pie.unit,
        labelledIndices: pie.slices.flatMap((s, i) => (s.labelled ? [i] : [])),
      }],
    }
  }
  if (shape === "dual_axis" || shape === "combo") {
    const two = input as ChartInputMap["dual_axis"] | ChartInputMap["combo"]
    const axes = [axis("x", "x", two.xAxis), axis("y_left", "y_left", two.yAxisLeft)]
    if (two.yAxisRight) axes.push(axis("y_right", "y_right", two.yAxisRight))
    return { axes, series: two.series }
  }
  const xy = input as ChartInputMap["line"]
  return { axes: [axis("x", "x", xy.xAxis), axis("y_left", "y_left", xy.yAxis)], series: xy.series }
}

function observation(params: {
  readonly id: string; readonly x: string | number | null; readonly y: number | null; readonly claimedLabel: boolean
  readonly axisId: string; readonly ctx: ChartBuildContext; readonly errorAbs: number | null; readonly prov: CanonicalProvenance
}): CanonicalObservation {
  const { x, y, ctx } = params
  const textLayer = params.claimedLabel && y !== null ? checkInBbox(String(y), ctx.bbox, ctx.words) : null
  const base = {
    id: params.id,
    x: { kind: typeof x === "number" ? ("number" as const) : ("category" as const), value: x ?? "", label: x === null ? "" : String(x) },
    // A model estimate has no position of its own: it is located by the chart's box.
    y, axisId: params.axisId, textLayer, prov: params.prov, bbox: ctx.bbox,
  }
  if (y === null) return { ...base, status: "unresolved", error_abs: null, error_basis: null }
  if (textLayer === "match") return { ...base, status: "labelled", error_abs: null, error_basis: null }
  return { ...base, status: "interpolated", error_abs: params.errorAbs, error_basis: "model_estimate" }
}

// Path I: every value is a model estimate unless the printed number is found inside the item's box.
export function chartFromModelInput(
  model: { readonly shape: ChartShape; readonly input: ChartInputMap[ChartShape] },
  ctx: ChartBuildContext,
  basis: ModelEstimateBasis,
): CanonicalChart {
  const { shape, input } = model
  const { axes, series } = normalize(shape, input)
  const bound = basis.errorBound
  const errorAbs = bound !== undefined && bound.calibCount >= basis.minCalibCharts ? bound.errorAbs : null
  return {
    chartType: shape,
    panelCount: 1,
    stacking: shape === "stacked_bar" || (shape === "area" && (input as ChartInputMap["area"]).stacked === true) ? "stacked" : "none",
    extractionMethod: "vlm",
    axes,
    series: series.map((s, ordinal): CanonicalSeries => {
      const axisId = s.axis === "right" ? "y_right" : "y_left"
      const claimed = new Set(s.labelledIndices ?? [])
      return {
        id: ctx.nextSeriesId(), ordinal, name: s.name, axisId, panel: 0,
        mark: s.mark ?? SHAPE_MARK[shape],
        unit: s.unit ? { symbol: s.unit, scale: 1, kind: s.unit === "%" ? "percent" : "other" } : null,
        observations: s.x.map((x, i) => observation({
          id: `${ctx.itemVersionId}.${String(ordinal)}.${String(i)}`, x, y: s.y[i], claimedLabel: claimed.has(i),
          axisId, ctx, errorAbs, prov: basis.prov,
        })),
      }
    }),
  }
}
