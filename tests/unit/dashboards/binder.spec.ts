import { expect, it } from "vitest"
import { bindWidget } from "../../../core/domain/dashboards/binder"

it("AC-76: the binder rejects outputs with data arrays, raw Plotly or URLs, and refs that do not exist or are not entitled", () => {
  const itemId = "itm_01J00000000000000000000001"
  const evidence = [{ itemId, kind: "chart" as const, entitled: true, series: ["Rate"] }]
  const widget = { id: "rate", kind: "chart", itemId, input: { seriesRefs: ["Rate"] } }
  expect(bindWidget(widget, evidence)).toMatchObject({ itemId, display: "redraw" })
  for (const input of [{ x: [1], y: [2] }, { layout: {} }, { url: "https://example.invalid" }, { seriesRefs: ["missing"] }]) {
    expect(bindWidget({ ...widget, input }, evidence)).toBeNull()
  }
  expect(bindWidget({ ...widget, data: [] }, evidence)).toBeNull()
  expect(bindWidget(widget, [])).toBeNull()
  expect(bindWidget(widget, [{ ...evidence[0], entitled: false }])).toBeNull()
})
