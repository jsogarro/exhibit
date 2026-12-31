import { describe, expect, it } from "vitest"

import {
  CHART_INPUT_SCHEMAS,
  CHART_SHAPES,
  type ChartShape,
  parseChartInput,
} from "../../../core/domain/charts/inputs"

const VALID_SAMPLES: Readonly<Record<ChartShape, Record<string, unknown>>> = {
  line: {
    title: "Policy rate",
    xAxis: { label: "Year", scale: "category" },
    yAxis: { label: "Rate", unit: "%", scale: "linear" },
    series: [{ name: "US", x: ["2022", "2023", "2024"], y: [4.25, 5.25, null] }],
  },
  bar: {
    title: "GDP growth",
    xAxis: { label: "Region" },
    yAxis: { label: "Growth", unit: "%" },
    orientation: "vertical",
    series: [{ name: "2024", x: ["US", "EA"], y: [2.1, 0.8] }],
  },
  stacked_bar: {
    title: "Revenue mix",
    xAxis: { label: "Quarter" },
    yAxis: { label: "USD", unit: "$bn" },
    series: [
      { name: "Core", x: ["Q1", "Q2"], y: [10, 12] },
      { name: "Other", x: ["Q1", "Q2"], y: [3, 4] },
    ],
  },
  area: {
    title: "Reserves",
    xAxis: { label: "Year" },
    yAxis: { label: "Billions", unit: "USD bn" },
    stacked: true,
    series: [{ name: "FX", x: [2021, 2022], y: [100, 110] }],
  },
  scatter: {
    title: "Inflation vs unemployment",
    xAxis: { label: "Unemployment", unit: "%" },
    yAxis: { label: "Inflation", unit: "%" },
    series: [{ name: "OECD", x: [3.5, 4.2, null], y: [2.8, 2.1, null] }],
  },
  pie: {
    title: "Portfolio allocation",
    unit: "%",
    slices: [
      { label: "Equities", value: 60, labelled: true },
      { label: "Bonds", value: 40 },
    ],
  },
  dual_axis: {
    title: "Yield and spread",
    xAxis: { label: "Month" },
    yAxisLeft: { label: "Yield", unit: "%" },
    yAxisRight: { label: "Spread", unit: "bp" },
    series: [
      { name: "10Y", axis: "left", mark: "line", x: ["Jan", "Feb"], y: [4.1, 4.3] },
      { name: "IG OAS", axis: "right", mark: "bar", x: ["Jan", "Feb"], y: [110, 105] },
    ],
  },
  combo: {
    title: "Volume and margin",
    xAxis: { label: "Year" },
    yAxisLeft: { label: "Volume", unit: "units" },
    yAxisRight: { label: "Margin", unit: "%" },
    series: [
      { name: "Units", mark: "bar", axis: "left", x: ["2023", "2024"], y: [50, 62] },
      { name: "Margin", mark: "line", axis: "right", x: ["2023", "2024"], y: [18.5, 19.2] },
    ],
  },
}

describe("chart helper input schemas", () => {
  it("AC-97@M1: every chart shape has an input schema that rejects Plotly JSON and unknown keys", () => {
    expect(CHART_SHAPES).toHaveLength(8)
    expect(Object.keys(CHART_INPUT_SCHEMAS).toSorted()).toEqual([...CHART_SHAPES].toSorted())

    const plotlyPayload = {
      data: [{ type: "scatter", x: [1, 2], y: [3, 4] }],
      layout: { title: "Raw Plotly" },
    }

    for (const shape of CHART_SHAPES) {
      const schema = CHART_INPUT_SCHEMAS[shape]
      const sample = VALID_SAMPLES[shape]

      expect(schema.safeParse(sample).success, `${shape} valid sample`).toBe(true)
      expect(parseChartInput(shape, sample)).toBeDefined()
      expect(schema.safeParse(plotlyPayload).success, `${shape} rejects Plotly JSON`).toBe(false)
      expect(
        schema.safeParse({ ...sample, unexpectedExtraKey: "nope" }).success,
        `${shape} rejects unknown top-level key`,
      ).toBe(false)
    }

    const badStringValue = {
      ...VALID_SAMPLES.line,
      series: [{ name: "US", x: ["2022"], y: ["4.25"] }],
    }
    expect(CHART_INPUT_SCHEMAS.line.safeParse(badStringValue).success).toBe(false)

    const badPieString = {
      ...VALID_SAMPLES.pie,
      slices: [{ label: "Equities", value: "60%" }],
    }
    expect(CHART_INPUT_SCHEMAS.pie.safeParse(badPieString).success).toBe(false)

    const mismatchedLengths = {
      ...VALID_SAMPLES.line,
      series: [{ name: "US", x: ["2022", "2023"], y: [4.25] }],
    }
    expect(CHART_INPUT_SCHEMAS.line.safeParse(mismatchedLengths).success).toBe(false)

    const badScatterLength = {
      ...VALID_SAMPLES.scatter,
      series: [{ name: "OECD", x: [3.5, 4.2], y: [2.8] }],
    }
    expect(CHART_INPUT_SCHEMAS.scatter.safeParse(badScatterLength).success).toBe(false)
  })
})
