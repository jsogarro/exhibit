import { describe, expect, it } from "vitest"

import { RunSummarySchema } from "../../../core/domain/ai/rule-table"
import { CHART_SHAPES } from "../../../core/domain/charts/inputs"
import { runMethodSelection, type SelectionArm } from "../../../eval/charts/method-choice"
import { createM2Method, createM4Method, createM5Method, createPathIMethod } from "../../../eval/charts/methods"
import { createM1Method } from "../../../eval/charts/methods/m1-path-v"
import { createM3Method } from "../../../eval/charts/methods/m3-hybrid"
import { HELPER_TOOL_NAMES } from "../../../eval/charts/path-i"
import { splitChartGold } from "../../../eval/charts/split"
import { type ChartModelCaller, formatChartId } from "../../../eval/charts/types"
import { syntheticCharts } from "./synthetic-charts"

const CHARTS = syntheticCharts()
const byId = new Map(CHARTS.map((c) => [formatChartId(c.gold.ref), c]))
const MODEL = "google/gemini-2.5-flash-lite"

// Path I and M3 get the chart's own helper call; the other arms get no usable answer, so they fail visibly.
const caller: ChartModelCaller = {
  call: (req) => {
    const chart = byId.get(req.chartId)
    if (!chart) return Promise.reject(new Error(`unknown chart ${req.chartId}`))
    const helper = { name: HELPER_TOOL_NAMES[chart.gold.shape], arguments: chart.input }
    return Promise.resolve(req.method === "path-i" || req.method === "M3" ? { toolCalls: [helper], costUsd: 0.002, latencyMs: 1 } : { content: null, costUsd: 0.001, latencyMs: 1 })
  },
}

const vectorFor = (input: { ref: { titleFingerprint: string } }) =>
  Promise.resolve(CHARTS.find((c) => c.gold.ref.titleFingerprint === input.ref.titleFingerprint)?.vector ?? null)

const ARMS: readonly SelectionArm[] = [
  { method: createM1Method(vectorFor), model: null },
  { method: createM2Method(), model: MODEL },
  { method: createM3Method(vectorFor), model: MODEL },
  { method: createM4Method(), model: MODEL },
  { method: createM5Method(createM2Method()), model: MODEL },
  { method: createPathIMethod(), model: MODEL },
]

const run = () => runMethodSelection({
  gold: CHARTS.map((c) => c.gold), arms: ARMS, caller, costCeilingUsd: 0.03,
  route: { model: MODEL, provider: "Google AI Studio", tableVersion: "a".repeat(64) },
  runId: "p2-reselect-synthetic", now: new Date("2026-12-28T00:00:00.000Z"),
})

describe("eval/charts full harness", () => {
  it("AC-97: the harness outputs per-shape accuracy with intervals and the chosen method and model per shape without human editing, and no result hides a redraw", async () => {
    const res = await run()
    const splits = splitChartGold(CHARTS.map((c) => c.gold))
    const selected = splits.dev.length + splits.calib.length

    expect(res.evaluations.map((e) => e.arm)).toEqual(["M1", "M2", "M3", "M4", "M5", "path-i"])
    for (const e of res.evaluations) {
      expect(e.partitions).toEqual(["dev", "calib"])
      // Every chart counts, as a prediction or as a failure with its reason.
      expect(e.report.totalCharts).toBe(selected)
      for (const s of Object.values(e.report.byShape)) {
        expect(s.seriesRecall.low).toBeLessThanOrEqual(s.seriesRecall.point + 1e-9)
        expect(s.seriesRecall.point).toBeLessThanOrEqual(s.seriesRecall.high + 1e-9)
      }
    }
    const m1 = res.evaluations[0].report.byShape
    expect(m1.line?.seriesRecall.point).toBeGreaterThan(0)
    expect(m1.bar?.seriesRecall.point).toBeGreaterThan(0)

    for (const shape of CHART_SHAPES) expect(res.record.byShape[shape]).toMatchObject({ method: "path-i", model: MODEL })
    expect(await run()).toEqual(res)
  })

  it("AC-97: each shape's error_abs is written to the run summary that the row's gate.run names, never to the rule row", async () => {
    const res = await run()
    const summary = RunSummarySchema.parse(res.summary)
    const calibLine = splitChartGold(CHARTS.map((c) => c.gold)).calibCountByShape.line
    expect(calibLine).toBeGreaterThanOrEqual(10)
    expect(summary.errorAbsByShape?.["path-i.line"]).toMatchObject({ calibCount: calibLine })
    expect(summary.errorAbsByShape?.["path-i.pie"]).toBeUndefined()
    expect(JSON.stringify(res.record)).not.toMatch(/errorAbs|error_abs|calibCount/)
  })
})
