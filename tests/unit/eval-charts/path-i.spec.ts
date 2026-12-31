import { describe, expect, it } from "vitest"

import { createPathIMethod, createRecordedChartCaller } from "../../../eval/charts/path-i"
import type { ChartExtractionInput } from "../../../eval/charts/types"

const SAMPLE_INPUT: ChartExtractionInput = {
  ref: {
    docSha256: "1".repeat(64),
    page: 1,
    regionOrdinal: 0,
    titleFingerprint: "policy-rate",
  },
  expectedShape: "line",
  cropDescription: "Synthetic policy rate line chart",
  textLayer: "Policy rate 2023 5.25% 2024 4.75%",
}

describe("Path I chart extraction method", () => {
  it("AC-97@M1: Path I drives the schemas through a recorded transport", async () => {
    await expect(fetch("https://example.invalid/blocked")).rejects.toThrow()

    const method = createPathIMethod()

    const validCaller = createRecordedChartCaller([
      {
        method: "path-i",
        task: "extract.chart.series",
        chartId: `${SAMPLE_INPUT.ref.docSha256}:1:0`,
        response: {
          toolCalls: [
            {
              name: "plot_line",
              arguments: {
                title: "Policy rate",
                xAxis: { label: "Year" },
                yAxis: { label: "Rate", unit: "%" },
                series: [
                  {
                    name: "Fed Funds",
                    x: ["2023", "2024"],
                    y: [5.25, 4.75],
                    labelledIndices: [0],
                  },
                ],
              },
            },
          ],
          costUsd: 0.004,
          latencyMs: 95,
        },
      },
    ])

    const okRes = await method.extract(SAMPLE_INPUT, validCaller)
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(okRes.prediction.shape).toBe("line")
      expect(okRes.prediction.series[0]?.points[0]?.labelled).toBe(true)
      expect(okRes.prediction.series[0]?.points[1]?.labelled).toBe(false)
    }

    const twoCallCaller = createRecordedChartCaller([
      {
        method: "path-i",
        task: "extract.chart.series",
        chartId: `${SAMPLE_INPUT.ref.docSha256}:1:0`,
        response: {
          toolCalls: [
            {
              name: "plot_line",
              arguments: {
                title: "A",
                xAxis: { label: "X" },
                yAxis: { label: "Y" },
                series: [{ name: "S", x: ["1"], y: [1] }],
              },
            },
            {
              name: "plot_bar",
              arguments: {
                title: "B",
                xAxis: { label: "X" },
                yAxis: { label: "Y" },
                series: [{ name: "S", x: ["1"], y: [1] }],
              },
            },
          ],
          costUsd: 0.004,
          latencyMs: 80,
        },
      },
    ])
    const twoRes = await method.extract(SAMPLE_INPUT, twoCallCaller)
    expect(twoRes.ok).toBe(false)
    if (!twoRes.ok) {
      expect(twoRes.reason).toBe("multiple_tool_calls")
    }

    const unknownHelperCaller = createRecordedChartCaller([
      {
        method: "path-i",
        task: "extract.chart.series",
        chartId: `${SAMPLE_INPUT.ref.docSha256}:1:0`,
        response: {
          toolCalls: [{ name: "plot_sankey", arguments: {} }],
          costUsd: 0.002,
          latencyMs: 60,
        },
      },
    ])
    const unknownRes = await method.extract(SAMPLE_INPUT, unknownHelperCaller)
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.reason).toBe("unknown_helper")
    }
  })
})
