import { describe, expect, it } from "vitest"

import { parseGoldChart } from "../../../eval/charts/gold"
import { runChartHarness } from "../../../eval/charts/harness"
import {
  createM2Method,
  createM4Method,
  createM5Method,
  createPathIMethod,
} from "../../../eval/charts/methods"
import { createRecordedChartCaller } from "../../../eval/charts/path-i"
import type { ChartExtractionInput, ChartMethod } from "../../../eval/charts/types"

const INPUT: ChartExtractionInput = {
  ref: {
    docSha256: "2".repeat(64),
    page: 3,
    regionOrdinal: 1,
    titleFingerprint: "gdp-growth",
  },
  expectedShape: "line",
  cropDescription: "GDP growth line chart",
  textLayer: "2023 2.0 2024 2.5",
}

const CHART_ID = `${INPUT.ref.docSha256}:3:1`

describe("eval/charts method arms", () => {
  it("AC-97@M1: each method arm runs through the ChartMethod interface on a recorded transport", async () => {
    const caller = createRecordedChartCaller([
      {
        method: "M2",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          content: {
            shape: "line",
            series: [
              {
                name: "GDP",
                axis: "left",
                points: [
                  { x: "2023", y: 2.0, labelled: true },
                  { x: "2024", y: 2.5, labelled: false },
                ],
              },
            ],
          },
          costUsd: 0.005,
          latencyMs: 110,
        },
      },
      {
        method: "M4",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          content: {
            shape: "line",
            axes: {
              left: [
                { value: 0, px: 200 },
                { value: 4, px: 100 },
              ],
            },
            series: [
              {
                name: "GDP",
                axis: "left",
                points: [
                  { x: "2023", yPx: 150 },
                  { x: "2024", yPx: 137.5 },
                ],
              },
            ],
          },
          costUsd: 0.006,
          latencyMs: 130,
        },
      },
      {
        method: "M5",
        task: "extract.check.second",
        chartId: CHART_ID,
        response: {
          content: {
            shape: "line",
            seriesCount: 1,
            yMin: 1.9,
            yMax: 2.6,
          },
          costUsd: 0.003,
          latencyMs: 90,
        },
      },
      {
        method: "path-i",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          toolCalls: [
            {
              name: "plot_line",
              arguments: {
                title: "GDP growth",
                xAxis: { label: "Year" },
                yAxis: { label: "Growth", unit: "%" },
                series: [{ name: "GDP", x: ["2023", "2024"], y: [2.0, 2.5] }],
              },
            },
          ],
          costUsd: 0.004,
          latencyMs: 100,
        },
      },
    ])

    const arms: readonly ChartMethod[] = [
      createM2Method(),
      createM4Method(),
      createM5Method(createM2Method()),
      createPathIMethod(),
    ]

    for (const arm of arms) {
      const res = await arm.extract(INPUT, caller)
      expect(res.ok, `${arm.id} succeeds on valid recorded response`).toBe(true)
      if (res.ok) {
        expect(res.prediction.shape).toBe("line")
        expect(res.prediction.series[0]?.points[0]?.y).toBeCloseTo(2.0, 4)
        expect(res.prediction.series[0]?.points[1]?.y).toBeCloseTo(2.5, 4)
      }
    }

    const badCaller = createRecordedChartCaller([
      {
        method: "M2",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          content: { shape: "line", series: "not-an-array" },
          costUsd: 0.005,
          latencyMs: 80,
        },
      },
      {
        method: "M4",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          content: { shape: "line", axes: { left: [{ value: 0, px: 100 }] }, series: [] },
          costUsd: 0.006,
          latencyMs: 80,
        },
      },
    ])

    const badM2 = await createM2Method().extract(INPUT, badCaller)
    expect(badM2.ok).toBe(false)

    const badM4 = await createM4Method().extract(INPUT, badCaller)
    expect(badM4.ok).toBe(false)
  })

  it("runs runChartHarness across splits using a recorded caller", async () => {
    const gold = parseGoldChart({
      ref: INPUT.ref,
      shape: "line",
      origin: "vector",
      hasPrintedLabels: true,
      axes: { x: { label: "Year" }, yLeft: { label: "Growth", unit: "%", span: 10 } },
      series: [
        {
          name: "GDP",
          axis: "left",
          points: [
            { x: "2023", y: 2.0, labelled: true },
            { x: "2024", y: 2.5, labelled: false },
          ],
        },
      ],
    })
    const caller = createRecordedChartCaller([
      {
        method: "path-i",
        task: "extract.chart.series",
        chartId: CHART_ID,
        response: {
          toolCalls: [
            {
              name: "plot_line",
              arguments: {
                title: "GDP",
                xAxis: { label: "Year" },
                yAxis: { label: "Growth", unit: "%" },
                series: [{ name: "GDP", x: ["2023", "2024"], y: [2.0, 2.5], labelledIndices: [0] }],
              },
            },
          ],
          costUsd: 0.004,
          latencyMs: 75,
        },
      },
    ])

    const run = await runChartHarness({
      gold: [gold],
      method: createPathIMethod(),
      caller,
    })
    expect(run.method).toBe("path-i")
    expect(run.calibErrorAbs.line.eligible).toBe(false)
    expect(run.calibErrorAbs.line.errorAbsPct).toBeNull()
  })
})
