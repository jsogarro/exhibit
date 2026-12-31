import { describe, expect, it } from "vitest"

import { buildRedrawReleaseCounts } from "../../../core/domain/charts/helpers"

describe("charts/release-counts", () => {
  it("AC-74: the release report counts redraws by shape and every redraw null by reason", () => {
    const summary = buildRedrawReleaseCounts([
      { shape: "line", hasRedraw: true, reason: null },
      { shape: "line", hasRedraw: true, reason: null },
      { shape: "bar", hasRedraw: true, reason: null },
      { shape: "pie", hasRedraw: true, reason: null },
      { shape: null, hasRedraw: false, reason: "no_helper_for_shape" },
      { shape: null, hasRedraw: false, reason: "no_helper_for_shape" },
      { shape: "scatter", hasRedraw: false, reason: "invalid_tool_input" },
    ])

    expect(summary.totalCharts).toBe(7)
    expect(summary.redrawCount).toBe(4)
    expect(summary.redrawNullCount).toBe(3)
    expect(summary.byShape.line).toBe(2)
    expect(summary.byShape.bar).toBe(1)
    expect(summary.byShape.pie).toBe(1)
    expect(summary.byShape.scatter).toBe(0)
    expect(summary.byShape.stacked_bar).toBe(0)
    expect(summary.byShape.area).toBe(0)
    expect(summary.byShape.dual_axis).toBe(0)
    expect(summary.byShape.combo).toBe(0)
    expect(summary.nullByReason).toEqual({
      no_helper_for_shape: 2,
      invalid_tool_input: 1,
    })
  })
})
