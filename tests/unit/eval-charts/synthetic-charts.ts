// Synthetic gold for the full P2 harness: B§10.2 strata (shape × vector/raster × printed labels), built from
// valid helper inputs, with a vector page for each vector line or bar chart so the Path V arms can read it.
import { createHash } from "node:crypto"

import { CHART_SHAPES, type ChartShape } from "../../../core/domain/charts/inputs"
import type { VectorPath } from "../../../core/domain/extraction/charts/path-v"
import type { PageWordBox } from "../../../core/domain/extraction/stage1/table-words"
import type { GoldChart } from "../../../eval/charts/gold"
import type { VectorSource } from "../../../eval/charts/methods/m1-path-v"

interface Series { name: string; axis?: "left" | "right"; x: (string | number | null)[]; y: (number | null)[] }
type Input = Record<string, unknown> & { title: string; series?: Series[]; slices?: { label: string; value: number }[] }

const SAMPLES: Readonly<Record<ChartShape, Input>> = {
  line: { title: "Policy rate", xAxis: { label: "Year" }, yAxis: { label: "Rate", unit: "%" }, series: [{ name: "US", x: ["2022", "2023", "2024"], y: [4.25, 5.25, 3.5] }] },
  bar: { title: "GDP growth", xAxis: { label: "Region" }, yAxis: { label: "Growth", unit: "%" }, orientation: "vertical", series: [{ name: "2024", x: ["US", "EA", "JP"], y: [2.1, 0.8, 1.4] }] },
  stacked_bar: { title: "Revenue mix", xAxis: { label: "Quarter" }, yAxis: { label: "USD" }, series: [{ name: "Core", x: ["Q1", "Q2"], y: [10, 12] }, { name: "Other", x: ["Q1", "Q2"], y: [3, 4] }] },
  area: { title: "Reserves", xAxis: { label: "Year" }, yAxis: { label: "Billions" }, stacked: true, series: [{ name: "FX", x: [2021, 2022], y: [100, 110] }] },
  scatter: { title: "Inflation vs unemployment", xAxis: { label: "Unemployment" }, yAxis: { label: "Inflation" }, series: [{ name: "OECD", x: [3.5, 4.2], y: [2.8, 2.1] }] },
  pie: { title: "Portfolio allocation", unit: "%", slices: [{ label: "Equities", value: 60 }, { label: "Bonds", value: 40 }] },
  dual_axis: { title: "Yield and spread", xAxis: { label: "Month" }, yAxisLeft: { label: "Yield" }, yAxisRight: { label: "Spread" }, series: [{ name: "10Y", axis: "left", mark: "line", x: ["Jan", "Feb"], y: [4.1, 4.3] } as Series, { name: "IG OAS", axis: "right", mark: "bar", x: ["Jan", "Feb"], y: [110, 105] } as Series] },
  combo: { title: "Volume and margin", xAxis: { label: "Year" }, yAxisLeft: { label: "Volume" }, yAxisRight: { label: "Margin" }, series: [{ name: "Units", mark: "bar", axis: "left", x: ["2023", "2024"], y: [50, 62] } as Series, { name: "Margin", mark: "line", axis: "right", x: ["2023", "2024"], y: [18.5, 19.2] } as Series] },
}

export interface SyntheticChart {
  readonly gold: GoldChart
  readonly input: Input
  readonly vector: VectorSource | null
}

const span = (ys: readonly (number | null)[]): number => {
  const v = ys.filter((y): y is number => y !== null)
  return Math.max(...v) - Math.min(...v) || 1
}

function scaled(shape: ChartShape, i: number): Input {
  const f = 1 + (i % 7) / 10
  const s = SAMPLES[shape]
  return {
    ...s,
    title: `${s.title} ${String(i)}`,
    ...(s.series ? { series: s.series.map((ser) => ({ ...ser, y: ser.y.map((y) => (y === null ? null : Math.round(y * f * 100) / 100)) })) } : {}),
    ...(s.slices ? { slices: s.slices.map((sl) => ({ ...sl, value: Math.round(sl.value * f * 100) / 100 })) } : {}),
  }
}

function goldFor(shape: ChartShape, input: Input, at: { readonly i: number; readonly origin: "vector" | "raster" }): GoldChart {
  const { i, origin } = at
  const series = input.slices
    ? [{ name: input.title, axis: "none" as const, points: input.slices.map((sl) => ({ x: sl.label, y: sl.value, labelled: false })) }]
    : (input.series ?? []).map((s) => ({ name: s.name, axis: s.axis === "right" ? ("right" as const) : ("left" as const), points: s.x.map((x, j) => ({ x: x ?? j, y: s.y[j], labelled: false })) }))
  const left = series.filter((s) => s.axis !== "right").flatMap((s) => s.points.map((p) => p.y))
  const right = series.filter((s) => s.axis === "right").flatMap((s) => s.points.map((p) => p.y))
  return {
    ref: { docSha256: createHash("sha256").update(`synthetic-doc-${String(i)}`).digest("hex"), page: 1, regionOrdinal: 0, titleFingerprint: input.title },
    shape, origin, hasPrintedLabels: Math.floor(i / 2) % 2 === 0,
    axes: { x: { label: "X" }, yLeft: { label: "Y", span: span(left) }, ...(right.length > 0 ? { yRight: { label: "Y2", span: span(right) } } : {}) },
    series,
  }
}

// Plot area in normalised page coordinates (y down); y axis 0..3T with ticks at 0, T, 2T, 3T.
const X0 = 0.2
const X1 = 0.8
const Y_TOP = 0.3
const Y_BOTTOM = 0.7
const GRAY = "rgb(0%,0%,0%)"
const BLUE = "rgb(10%,30%,80%)"
const word = (x: number, y: number, text: string): PageWordBox => ({ x, y, w: 0.01 * text.length + 0.01, h: 0.012, text })

function vectorFor(shape: "line" | "bar", s: Series): VectorSource {
  const ys = s.y.map((y) => y ?? 0)
  const tick = Math.ceil(Math.max(...ys) / 3)
  const yAt = (v: number): number => Y_BOTTOM - (v / (3 * tick)) * (Y_BOTTOM - Y_TOP)
  const xAt = (j: number): number => X0 + ((j + 0.5) * (X1 - X0)) / s.x.length
  const paths: VectorPath[] = [
    { points: [[X0, Y_BOTTOM], [X1, Y_BOTTOM]], stroke: GRAY, fill: null, closed: false },
    { points: [[X0, Y_TOP], [X0, Y_BOTTOM]], stroke: GRAY, fill: null, closed: false },
  ]
  const words: PageWordBox[] = []
  for (const t of [0, 1, 2, 3].map((k) => k * tick)) {
    paths.push({ points: [[X0 - 0.007, yAt(t)], [X0, yAt(t)]], stroke: GRAY, fill: null, closed: false })
    words.push(word(X0 - 0.05, yAt(t) - 0.006, String(t)))
  }
  s.x.forEach((x, j) => { words.push(word(xAt(j) - 0.015, Y_BOTTOM + 0.01, String(x))) })
  if (shape === "line") {
    paths.push({ points: ys.map((y, j) => [xAt(j), yAt(y)] as const), stroke: BLUE, fill: null, closed: false })
    paths.push({ points: [[X0 + 0.02, Y_TOP - 0.03], [X0 + 0.05, Y_TOP - 0.03]], stroke: BLUE, fill: null, closed: false })
  } else {
    const half = (X1 - X0) / s.x.length / 4
    ys.forEach((y, j) => { paths.push({ points: [[xAt(j) - half, Y_BOTTOM], [xAt(j) + half, Y_BOTTOM], [xAt(j) + half, yAt(y)], [xAt(j) - half, yAt(y)]], stroke: null, fill: BLUE, closed: true }) })
    paths.push({ points: [[X0 + 0.02, Y_TOP - 0.035], [X0 + 0.04, Y_TOP - 0.035], [X0 + 0.04, Y_TOP - 0.025], [X0 + 0.02, Y_TOP - 0.025]], stroke: null, fill: BLUE, closed: true })
  }
  words.push(word(X0 + 0.055, Y_TOP - 0.036, s.name))
  return { page: { widthPt: 612, heightPt: 792, paths }, words, bbox: { x: X0 - 0.1, y: Y_TOP - 0.08, w: X1 - X0 + 0.15, h: Y_BOTTOM - Y_TOP + 0.12 } }
}

// 200 charts: 60 line, 40 bar, and the other six shapes 16 or 17 each; even ordinals are vector, odd raster.
export function syntheticCharts(n = 200): SyntheticChart[] {
  const weights: [ChartShape, number][] = [["line", 60], ["bar", 40], ...CHART_SHAPES.filter((s) => s !== "line" && s !== "bar").map((s, k): [ChartShape, number] => [s, k < 4 ? 17 : 16])]
  const shapes = weights.flatMap(([s, w]) => Array<ChartShape>(w).fill(s)).slice(0, n)
  return shapes.map((shape, i) => {
    const origin = i % 2 === 0 ? "vector" : "raster"
    const input = scaled(shape, i)
    const vector = origin === "vector" && (shape === "line" || shape === "bar") ? vectorFor(shape, (input.series ?? [])[0]) : null
    return { gold: goldFor(shape, input, { i, origin }), input, vector }
  })
}
