import { describe, expect, it } from "vitest"

import { PlotlyAllowlistError, validatePlotlyFigure } from "../../../core/domain/charts/allowlist"
import { MAX_CHART_STRING_LEN } from "../../../core/domain/charts/escape"
import { buildPlotFigure } from "../../../core/domain/charts/helpers"

const VALID_BASE = {
  data: [{ type: "scatter", mode: "lines+markers", name: "Rate", x: ["2023", "2024"], y: [2.5, 4.25] }],
  layout: { title: { text: "Rate" } },
}

describe("charts/allowlist", () => {
  it("AC-65: the validator rejects layout.images, source/href/url keys, URL-bearing shapes, updatemenus with arbitrary args, config, transforms and HTML in strings", () => {
    expect(() => validatePlotlyFigure(VALID_BASE)).not.toThrow()

    expect(() =>
      validatePlotlyFigure({
        ...VALID_BASE,
        layout: { ...VALID_BASE.layout, images: [{ source: "https://evil.example/x.png" }] },
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], href: "https://evil.example" }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], url: "https://evil.example/data" }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], source: "https://evil.example/src" }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        ...VALID_BASE,
        layout: {
          ...VALID_BASE.layout,
          shapes: [{ type: "path", path: "https://evil.example/shape.svg" }],
        },
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        ...VALID_BASE,
        layout: {
          ...VALID_BASE.layout,
          updatemenus: [{ buttons: [{ method: "restyle", args: [{ "marker.color": "red" }] }] }],
        },
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        ...VALID_BASE,
        config: { displayModeBar: true },
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], transforms: [{ type: "filter" }] }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], name: '<a href="https://evil.example">Click</a>' }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: VALID_BASE.data,
        layout: { title: { text: "<img src=x onerror=alert(1)>" } },
      }),
    ).toThrow(PlotlyAllowlistError)

    expect(() =>
      validatePlotlyFigure({
        data: [{ ...VALID_BASE.data[0], customdata: ["https://evil.example/leak"] }],
        layout: VALID_BASE.layout,
      }),
    ).toThrow(PlotlyAllowlistError)
  })

  it("AC-65: document strings are escaped and capped; interpolated points get hollow markers set by code", () => {
    const longTitle = `<script>alert(1)</script> ${"A".repeat(200)}`
    const hostileAxis = '<img src=x onerror="alert(1)"> Axis & "Units"'
    const hostileSeries = '<a href="https://evil.example">Rate</a>'

    const fig = buildPlotFigure("line", {
      title: longTitle,
      xAxis: { label: hostileAxis, scale: "category" },
      yAxis: { label: "<b>Y</b>", unit: "<%>", scale: "linear" },
      series: [
        {
          name: hostileSeries,
          x: ["<b>2023</b>", "2024", "2025"],
          y: [2.5, 4.25, 3.75],
          labelledIndices: [0, 2],
        },
      ],
    })

    const titleText = (fig.layout.title as { text: string }).text
    const xTitleText = (fig.layout.xaxis as { title: { text: string } }).title.text
    const yTitleText = (fig.layout.yaxis as { title: { text: string } }).title.text
    const trace = fig.data[0]
    const seriesName = String(trace.name)

    expect(titleText).not.toContain("<")
    expect(titleText).not.toContain(">")
    expect(titleText.length).toBeLessThanOrEqual(MAX_CHART_STRING_LEN)
    expect(xTitleText).not.toContain("<")
    expect(xTitleText).not.toContain(">")
    expect(xTitleText).toContain("&lt;")
    expect(yTitleText).not.toContain("<")
    expect(yTitleText).toContain("&lt;")
    expect(seriesName).not.toContain("<")
    expect(seriesName).toContain("&lt;")

    const marker = trace.marker as { symbol: readonly string[] }
    expect(marker.symbol).toEqual(["circle", "circle-open", "circle"])
    const textArr = trace.text as readonly string[]
    expect(textArr[1]).toContain("(estimated)")
  })
})
