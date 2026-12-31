import { buildPlotFigure } from "../../../core/domain/charts/helpers"
import { CHART_SHAPES, type ChartInputMap, type ChartShape } from "../../../core/domain/charts/inputs"
import { requirePage } from "../../_boundary/page-gate"
import { MatrixClient, type MatrixFigureEntry } from "./MatrixClient"

export const dynamic = "force-dynamic"

const HOSTILE_SERIES_NAME = '<img src=x onerror="window.matrixXssTriggered=1">Policy Rate'

const MATRIX_INPUTS: ChartInputMap = {
  line: {
    title: "Line Chart",
    xAxis: { label: "Year", scale: "category" },
    yAxis: { label: "Rate", unit: "%", scale: "linear" },
    series: [
      {
        name: HOSTILE_SERIES_NAME,
        x: ["2022", "2023", "2024"],
        y: [4.25, 5.25, 4.75],
        labelledIndices: [0, 2],
      },
    ],
  },
  bar: {
    title: "Bar Chart",
    xAxis: { label: "Region", scale: "category" },
    yAxis: { label: "GDP", unit: "%", scale: "linear" },
    series: [{ name: "GDP", x: ["US", "EA", "UK"], y: [2.1, 0.8, 1.1], labelledIndices: [0, 1] }],
  },
  stacked_bar: {
    title: "Stacked Bar Chart",
    xAxis: { label: "Quarter", scale: "category" },
    yAxis: { label: "USD", unit: "$M", scale: "linear" },
    series: [
      { name: "Core", x: ["Q1", "Q2"], y: [10, 12], labelledIndices: [0] },
      { name: "Other", x: ["Q1", "Q2"], y: [3, 4], labelledIndices: [1] },
    ],
  },
  area: {
    title: "Area Chart",
    xAxis: { label: "Year", scale: "linear" },
    yAxis: { label: "Reserves", unit: "USD bn", scale: "linear" },
    stacked: false,
    series: [{ name: "Reserves", x: [2021, 2022, 2023], y: [100, 110, 118], labelledIndices: [0] }],
  },
  scatter: {
    title: "Scatter Chart",
    xAxis: { label: "Unemployment", unit: "%", scale: "linear" },
    yAxis: { label: "Inflation", unit: "%", scale: "linear" },
    series: [{ name: "OECD", x: [3.5, 4.2, 5.0], y: [2.8, 2.1, 1.7], labelledIndices: [0, 2] }],
  },
  pie: {
    title: "Pie Chart",
    unit: "%",
    slices: [
      { label: "Equities", value: 55, labelled: true },
      { label: "Bonds", value: 35, labelled: false },
      { label: "Cash", value: 10, labelled: true },
    ],
  },
  dual_axis: {
    title: "Dual Axis Chart",
    xAxis: { label: "Month", scale: "category" },
    yAxisLeft: { label: "Yield", unit: "%", scale: "linear" },
    yAxisRight: { label: "Spread", unit: "bp", scale: "linear" },
    series: [
      { name: "Yield", axis: "left", mark: "line", x: ["Jan", "Feb", "Mar"], y: [4.1, 4.3, 4.2], labelledIndices: [0] },
      { name: "Spread", axis: "right", mark: "bar", x: ["Jan", "Feb", "Mar"], y: [110, 105, 112], labelledIndices: [2] },
    ],
  },
  combo: {
    title: "Combo Chart",
    xAxis: { label: "Year", scale: "category" },
    yAxisLeft: { label: "Volume", unit: "k", scale: "linear" },
    yAxisRight: { label: "Margin", unit: "%", scale: "linear" },
    series: [
      { name: "Volume", mark: "bar", axis: "left", x: ["2022", "2023", "2024"], y: [50, 62, 70], labelledIndices: [0, 1, 2] },
      { name: "Margin", mark: "line", axis: "right", x: ["2022", "2023", "2024"], y: [18.5, 19.2, 20.1], labelledIndices: [0] },
    ],
  },
}

function buildMatrixFigures(): readonly MatrixFigureEntry[] {
  return CHART_SHAPES.map((shape: ChartShape) => {
    const fig = buildPlotFigure(shape, MATRIX_INPUTS[shape])
    return {
      shape,
      data: fig.data,
      layout: { ...fig.layout, width: 480, height: 300 },
    }
  })
}

export default async function ChartMatrixPage() {
  await requirePage()
  const figures = buildMatrixFigures()
  return <MatrixClient figures={figures} />
}
