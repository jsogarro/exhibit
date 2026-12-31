import { describe, expect, it } from "vitest"

import { parseChartInput } from "../../../core/domain/charts/inputs"
import { checkHelperCall, helperInput, runPathI } from "../../../core/domain/extraction/charts/path-i"

const LINE_ARGS = {
  title: "Inflation",
  xAxis: { label: "Year" },
  yAxis: { label: "Percent", unit: "%" },
  series: [{ name: "CPI", x: [2021, 2022, 2023], y: [4.7, 8, 4.1] }],
}
const GOOD = { calls: [{ name: "plot_line", arguments: LINE_ARGS }] }
const PLOTLY = { data: [{ type: "scatter", x: [1], y: [2] }], layout: { title: "x" } }
const BAD_OUTPUTS: readonly (readonly [string, unknown])[] = [
  ["Plotly JSON at the top level", PLOTLY],
  ["Plotly JSON as the arguments", { calls: [{ name: "plot_line", arguments: PLOTLY }] }],
  ["an unknown helper", { calls: [{ name: "plot_sankey", arguments: LINE_ARGS }] }],
  ["more than one call", { calls: [GOOD.calls[0], GOOD.calls[0]] }],
  ["no call", { calls: [] }],
  ["arguments the helper schema rejects", { calls: [{ name: "plot_line", arguments: { ...LINE_ARGS, stacked: true } }] }],
]

describe("extraction/path-i", () => {
  it("AC-74: a model output with Plotly JSON, an unknown helper or more than one call is rejected and retried once, then the item keeps its crop with redraw null and reason invalid_tool_input", async () => {
    for (const [label, raw] of BAD_OUTPUTS) {
      expect({ label, ok: checkHelperCall(raw).ok }).toEqual({ label, ok: false })
      let attempts = 0
      const outcome = await runPathI(() => {
        attempts += 1
        return Promise.resolve(raw)
      })
      expect({ label, attempts, outcome }).toEqual({ label, attempts: 2, outcome: { ok: false, redraw: null, reason: "invalid_tool_input", attempts: 2 } })
    }
    const outputs = [BAD_OUTPUTS[2][1], GOOD]
    const retried = await runPathI((n: number) => Promise.resolve(outputs[n]))
    expect(retried).toEqual({ ok: true, shape: "line", input: parseChartInput("line", LINE_ARGS), attempts: 2 })
    expect(await runPathI(() => Promise.resolve(GOOD))).toMatchObject({ ok: true, attempts: 1 })
  })

  it("AC-74: a shape no helper covers gets reason no_helper_for_shape; Path V data goes through the same helper input", async () => {
    let attempts = 0
    const outcome = await runPathI(() => {
      attempts += 1
      return Promise.resolve({ calls: [{ name: "no_helper_for_shape", arguments: { shape: "map" } }] })
    })
    expect(outcome).toEqual({ ok: false, redraw: null, reason: "no_helper_for_shape", attempts: 1 })
    expect(attempts).toBe(1)
    expect(helperInput("map", LINE_ARGS)).toEqual({ ok: false, reason: "no_helper_for_shape" })
    // Path V fills the helper input directly; the same zod schema accepts or rejects it.
    expect(helperInput("line", LINE_ARGS)).toEqual({ ok: true, shape: "line", input: parseChartInput("line", LINE_ARGS) })
    expect(helperInput("line", { ...LINE_ARGS, series: [{ name: "CPI", x: [2021], y: [1, 2] }] })).toEqual({ ok: false, reason: "invalid_tool_input" })
  })
})
