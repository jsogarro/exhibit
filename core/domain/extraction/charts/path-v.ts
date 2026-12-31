import type { CanonicalAxis, CanonicalBox, CanonicalChart, CanonicalObservation, CanonicalSeries } from "../../canonical/page.schema"
import type { ChartShape } from "../../charts/inputs"
import type { Id } from "../../ids"
import { parseNumber } from "../numbers"
import type { PageWordBox } from "../stage1/tables"
import { wordsInBox } from "../textlayer-check"
import { helperInput, type RedrawNullReason } from "./path-i"

export type Pt = readonly [number, number]

// One subpath from `pdftocairo -svg`, in page coordinates normalised to 0..1 (y down).
export interface VectorPath {
  readonly points: readonly Pt[]
  readonly stroke: string | null
  readonly fill: string | null
  readonly closed: boolean
}

export interface VectorPage {
  readonly widthPt: number
  readonly heightPt: number
  readonly paths: readonly VectorPath[]
}

export interface YCalibration {
  readonly intercept: number
  readonly slope: number
  readonly residualValue: number
  readonly residualPt: number
  readonly ticks: readonly { readonly text: string; readonly value: number; readonly bbox: CanonicalBox }[]
}

export interface PathVSeries {
  readonly name: string
  readonly color: string
  readonly points: readonly (Pt | null)[]
  readonly y: readonly (number | null)[]
}

const POINT_HALF = 0.002
const pointBox = (p: Pt | null): CanonicalBox | null =>
  p === null ? null : { x: Math.max(0, p[0] - POINT_HALF), y: Math.max(0, p[1] - POINT_HALF), w: 2 * POINT_HALF, h: 2 * POINT_HALF }

export type PathVRead =
  | {
      readonly ok: true
      readonly shape: Extract<ChartShape, "line" | "bar">
      readonly xLabels: readonly string[] | null
      readonly series: readonly PathVSeries[]
      readonly yAxis: YCalibration | null
    }
  | { readonly ok: false; readonly reason: "no_vector_data" | "unsupported_shape" }

const BOX_PAD = 0.005
const MIN_TICKS = 3
const SWATCH_MAX = 0.06
const X_CLUSTER = 0.006
const NEAR = 0.03

const xs = (p: VectorPath): number[] => p.points.map((q) => q[0])
const ys = (p: VectorPath): number[] => p.points.map((q) => q[1])
const span = (v: readonly number[]): number => Math.max(...v) - Math.min(...v)
const centre = (w: PageWordBox): Pt => [w.x + w.w / 2, w.y + w.h / 2]

function isGray(color: string | null): boolean {
  const m = color === null ? null : /rgb\(([\d.]+)%?,\s*([\d.]+)%?,\s*([\d.]+)%?\)/.exec(color)
  return m === null || (Math.abs(Number(m[1]) - Number(m[2])) < 1 && Math.abs(Number(m[2]) - Number(m[3])) < 1)
}

function inside(p: VectorPath, b: CanonicalBox): boolean {
  return p.points.every(([x, y]) => x >= b.x - BOX_PAD && x <= b.x + b.w + BOX_PAD && y >= b.y - BOX_PAD && y <= b.y + b.h + BOX_PAD)
}

const isRect = (p: VectorPath): boolean =>
  p.fill !== null && p.points.length >= 4 && new Set(xs(p).map((v) => v.toFixed(4))).size === 2 && new Set(ys(p).map((v) => v.toFixed(4))).size === 2

function legendName(swatch: VectorPath, words: readonly PageWordBox[]): { name: string; box: CanonicalBox } | null {
  const [sx1, sy] = [Math.max(...xs(swatch)), (Math.min(...ys(swatch)) + Math.max(...ys(swatch))) / 2]
  const line = words
    .filter((w) => Math.abs(centre(w)[1] - sy) <= w.h && w.x >= sx1 - 0.002)
    .toSorted((a, b) => a.x - b.x)
  const out: PageWordBox[] = []
  for (const w of line) {
    const last = out.at(-1)
    if ((last === undefined && w.x - sx1 > NEAR) || (last !== undefined && w.x - (last.x + last.w) > 0.01)) break
    out.push(w)
  }
  if (out.length === 0) return null
  const x1 = Math.max(...out.map((w) => w.x + w.w))
  return { name: out.map((w) => w.text).join(" "), box: { x: out[0].x, y: out[0].y, w: x1 - out[0].x, h: out[0].h } }
}

// Value = intercept + slope × y from ≥ 3 numeric tick labels left of the plot, snapped to their tick marks.
function calibrateY(words: readonly PageWordBox[], axis: { readonly plot: CanonicalBox; readonly tickMarks: readonly VectorPath[]; readonly heightPt: number }): YCalibration | null {
  const { plot, tickMarks: ticksMarks, heightPt } = axis
  const labels = words.filter((w) => {
    const [, cy] = centre(w)
    return w.x + w.w <= plot.x + 0.002 && cy >= plot.y - 0.02 && cy <= plot.y + plot.h + 0.02 && parseNumber(w.text).value !== null
  })
  const pts = labels.map((w) => {
    const [, cy] = centre(w)
    const mark = ticksMarks.find((t) => Math.abs(t.points[0][1] - cy) <= w.h && Math.min(...xs(t)) >= w.x + w.w - 0.002 && Math.min(...xs(t)) - (w.x + w.w) <= NEAR)
    return { y: mark ? mark.points[0][1] : cy, v: parseNumber(w.text).value ?? 0, w }
  })
  if (new Set(pts.map((p) => p.v)).size < MIN_TICKS) return null
  const n = pts.length
  const my = pts.reduce((s, p) => s + p.y, 0) / n
  const mv = pts.reduce((s, p) => s + p.v, 0) / n
  const sxx = pts.reduce((s, p) => s + (p.y - my) ** 2, 0)
  if (sxx === 0) return null
  const slope = pts.reduce((s, p) => s + (p.y - my) * (p.v - mv), 0) / sxx
  const intercept = mv - slope * my
  const residualValue = Math.max(...pts.map((p) => Math.abs(intercept + slope * p.y - p.v)))
  return {
    intercept, slope, residualValue,
    residualPt: slope === 0 ? 0 : (residualValue / Math.abs(slope)) * heightPt,
    ticks: pts.toSorted((a, b) => b.y - a.y).map((p) => ({ text: p.w.text, value: p.v, bbox: { x: p.w.x, y: p.w.y, w: p.w.w, h: p.w.h } })),
  }
}

function clusters(values: readonly number[]): number[] {
  const out: number[][] = []
  for (const v of values.toSorted((a, b) => a - b)) {
    const last = out.at(-1)
    if (last && v - last[last.length - 1] <= X_CLUSTER) last.push(v)
    else out.push([v])
  }
  return out.map((c) => c.reduce((s, v) => s + v, 0) / c.length)
}

function yAtX(p: VectorPath, x: number): number | null {
  const pts = p.points.toSorted((a, b) => a[0] - b[0])
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const [[x0, y0], [x1, y1]] = [pts[i], pts[i + 1]]
    if (x >= x0 - X_CLUSTER && x <= x1 + X_CLUSTER) return x1 === x0 ? y0 : y0 + ((Math.min(Math.max(x, x0), x1) - x0) / (x1 - x0)) * (y1 - y0)
  }
  return null
}

function xLabelsFor(positions: readonly number[], words: readonly PageWordBox[], plotBottom: number): string[] | null {
  const below = words.filter((w) => centre(w)[1] > plotBottom && centre(w)[1] - plotBottom < 0.05)
  const step = positions.length > 1 ? Math.min(...positions.slice(1).map((p, i) => p - positions[i])) : 1
  const labels = positions.map((x) => {
    const near = below.filter((w) => Math.abs(centre(w)[0] - x) <= step / 2).toSorted((a, b) => a.x - b.x)
    return near.map((w) => w.text).join(" ")
  })
  return labels.every((l) => l !== "") ? labels : null
}

export function readVectorChart(page: VectorPage, pageWords: readonly PageWordBox[] | null, bbox: CanonicalBox): PathVRead {
  const words = pageWords === null ? [] : wordsInBox(pageWords, bbox)
  const paths = page.paths.filter((p) => inside(p, bbox))
  const coloured = paths.filter((p) => !isGray(p.stroke ?? p.fill))
  const swatches = coloured.filter((p) => span(xs(p)) <= SWATCH_MAX && span(ys(p)) <= SWATCH_MAX && legendName(p, words) !== null)
  const marks = coloured.filter((p) => !swatches.includes(p))
  const lines = marks.filter((p) => p.stroke !== null && p.fill === null && p.points.length >= 2)
  const bars = marks.filter(isRect)
  if (lines.length === 0 && bars.length === 0) return { ok: false, reason: "no_vector_data" }
  if (lines.length > 0 && bars.length > 0) return { ok: false, reason: "unsupported_shape" }

  const geometry = paths.filter((p) => !swatches.includes(p) && (span(xs(p)) > 0.02 || span(ys(p)) > 0.02 || marks.includes(p)))
  const gx = geometry.flatMap(xs)
  const gy = geometry.flatMap(ys)
  const dataX = marks.flatMap(xs)
  const plot = { x: Math.min(...dataX), y: Math.min(...gy), w: Math.max(...gx) - Math.min(...dataX), h: Math.max(...gy) - Math.min(...gy) }
  const tickMarks = paths.filter((p) => isGray(p.stroke) && p.points.length === 2 && span(ys(p)) < 0.001 && span(xs(p)) < 0.02)
  const yAxis = calibrateY(words, { plot, tickMarks, heightPt: page.heightPt })
  const value = (y: number | null): number | null => (y === null || yAxis === null ? null : yAxis.intercept + yAxis.slope * y)
  const colourOf = (p: VectorPath): string => (lines.length > 0 ? (p.stroke ?? "") : (p.fill ?? ""))
  const groups = new Map<string, VectorPath[]>()
  for (const m of marks) groups.set(colourOf(m), [...(groups.get(colourOf(m)) ?? []), m])
  const names = new Map(swatches.map((s) => [colourOf(s), legendName(s, words)?.name ?? ""]))

  const positions = lines.length > 0
    ? clusters(lines.flatMap(xs))
    : clusters(bars.map((b) => (Math.min(...xs(b)) + Math.max(...xs(b))) / 2))
  // Each datum's page position: the line's height at the category, or the bar's far edge from zero.
  const pointAt = (members: readonly VectorPath[], x: number): Pt | null => {
    if (lines.length > 0) {
      const y = members.map((p) => yAtX(p, x)).find((v) => v !== null) ?? null
      return y === null ? null : [x, y]
    }
    const bar = members.find((b) => Math.abs((Math.min(...xs(b)) + Math.max(...xs(b))) / 2 - x) <= X_CLUSTER)
    if (!bar) return null
    const [top, bottom] = [Math.min(...ys(bar)), Math.max(...ys(bar))]
    return [x, Math.abs(value(top) ?? 0) >= Math.abs(value(bottom) ?? 0) ? top : bottom]
  }
  const series = [...groups].map(([color, members], i): PathVSeries => {
    const points = positions.map((x) => pointAt(members, x))
    const legend = names.get(color)
    return { name: legend === undefined || legend === "" ? `Series ${String(i + 1)}` : legend, color, points, y: points.map((p) => value(p?.[1] ?? null)) }
  })
  return { ok: true, shape: lines.length > 0 ? "line" : "bar", xLabels: xLabelsFor(positions, words, plot.y + plot.h), series, yAxis }
}

export type PathVChartResult =
  | { readonly ok: true; readonly chart: CanonicalChart; readonly axisResolved: boolean }
  | { readonly ok: false; readonly reason: RedrawNullReason }

// Path V data passes through the same helper `input` as Path I before it becomes a canonical chart.
export function chartFromPathV(
  read: Extract<PathVRead, { ok: true }>,
  ctx: { readonly itemVersionId: string; readonly title: string; readonly nextSeriesId: () => Id<"ser">; readonly names?: readonly string[] },
): PathVChartResult {
  const x = read.xLabels ?? read.series[0].y.map((_, i) => i)
  const names = read.series.map((s, i) => ctx.names?.[i] ?? s.name)
  const checked = helperInput(read.shape, {
    title: ctx.title || "Chart", xAxis: { label: "x", scale: "category" }, yAxis: { label: "value" },
    series: read.series.map((s, i) => ({ name: names[i], x, y: s.y })),
  })
  if (!checked.ok) return { ok: false, reason: checked.reason }
  const cal = read.yAxis
  const axes: CanonicalAxis[] = [
    {
      id: "x", role: "x", panel: 0, scale: "categorical", label: "", unit: null,
      ticks: (read.xLabels ?? []).map((text) => ({ text, value: null, bbox: { x: 0, y: 0, w: 0, h: 0 } })),
    },
    {
      id: "y_left", role: "y_left", panel: 0, scale: "linear", label: "", unit: null, ticks: cal ? [...cal.ticks] : [],
      ...(cal ? { calibration: { residualPx: cal.residualPt, nTicks: cal.ticks.length } } : {}),
    },
  ]
  const series = read.series.map((s, ordinal): CanonicalSeries => ({
    id: ctx.nextSeriesId(), ordinal, name: names[ordinal], axisId: "y_left", panel: 0,
    mark: read.shape === "line" ? "line" : "bar", color: s.color,
    observations: s.y.map((y, i): CanonicalObservation => ({
      id: `${ctx.itemVersionId}.${String(ordinal)}.${String(i)}`,
      x: { kind: "category", value: x[i], ...(read.xLabels ? { label: read.xLabels[i] } : {}) },
      y, axisId: "y_left", textLayer: null, prov: { method: "vector_path" }, bbox: pointBox(s.points[i]),
      ...(y === null || cal === null
        ? { status: "unresolved" as const, error_abs: null, error_basis: null }
        : { status: "interpolated" as const, error_abs: cal.residualValue, error_basis: "calibration_residual" as const }),
    })),
  }))
  return { ok: true, axisResolved: cal !== null, chart: { chartType: read.shape, panelCount: 1, stacking: "none", extractionMethod: "vector_path", axes, series } }
}
