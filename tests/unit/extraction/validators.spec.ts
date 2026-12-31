import { describe, expect, it } from "vitest"

import type { CanonicalAxis, CanonicalCell, CanonicalChart, CanonicalTable, CanonicalUnit } from "../../../core/domain/canonical/page.schema"
import { validateChart, validateTable } from "../../../core/domain/extraction/validators"

const USD: CanonicalUnit = { symbol: "$", scale: 1e6, currency: "USD", kind: "currency" }
const PCT: CanonicalUnit = { symbol: "%", scale: 1, kind: "percent" }

function signOf(value: number | null): CanonicalCell["sign"] {
  if (value === null) return "na"
  if (value === 0) return "zero"
  return value < 0 ? "neg" : "pos"
}

function cell([row, col]: readonly [number, number], text: string, extra: Partial<CanonicalCell> = {}): CanonicalCell {
  const value = /^-?[\d.]+$/.test(text) ? Number(text) : null
  const isHeader = row === 0 || col === 0
  return {
    id: `t.r${String(row)}c${String(col)}`, row, col, rowSpan: 1, colSpan: 1, text, value,
    sign: signOf(value),
    unit: null, rowHeaderIds: isHeader ? [] : [`t.r${String(row)}c0`], colHeaderIds: isHeader ? [] : [`t.r0c${String(col)}`],
    period: null, isHeader, isTotal: false, isEstimateInSource: false, footnoteRefs: [], ...extra,
  }
}

// Region | 2023 | 2024, three regions and a total row.
function table(values: readonly (readonly [string, string])[], unit: CanonicalUnit, totalFlagged = true): CanonicalTable {
  const cells: CanonicalCell[] = [cell([0, 0], "Region"), cell([0, 1], "2023"), cell([0, 2], "2024")]
  values.forEach(([a, b], i) => {
    const row = i + 1
    const isTotal = totalFlagged && i === values.length - 1
    cells.push(cell([row, 0], isTotal ? "Total" : `R${String(row)}`, { isTotal }))
    cells.push(cell([row, 1], a, { unit, isTotal }), cell([row, 2], b, { unit, isTotal }))
  })
  return { nRows: values.length + 1, nCols: 3, headerRows: 1, headerCols: 1, extractionMethod: "text_layer", cells }
}

const axis = (ticks: readonly number[], residualPx: number): CanonicalAxis => ({
  id: "y_left", role: "y_left", panel: 0, scale: "linear", label: "Percent", unit: PCT,
  ticks: ticks.map((v, i) => ({ text: String(v), value: v, bbox: { x: 0.1, y: 0.9 - i * 0.1, w: 0.02, h: 0.01 } })),
  calibration: { residualPx, nTicks: ticks.length },
})
const chart = (yAxis: CanonicalAxis): CanonicalChart => ({ chartType: "line", panelCount: 1, extractionMethod: "vector_path", axes: [yAxis], series: [] })

describe("extraction/validators", () => {
  it("extraction: grid consistency, header coverage, subtotal checks only on flagged totals with additive units, tick monotonicity and calibration residual gate complete", () => {
    const good = table([["10.1", "11"], ["20.2", "21"], ["30.3", "32"], ["60.6", "64"]], USD)
    expect(validateTable(good)).toEqual({ status: "complete", warnings: [] })

    // rounding: each constituent may be off by one in its last printed digit
    expect(validateTable(table([["10.1", "11"], ["20.2", "21"], ["30.3", "32"], ["60.8", "64"]], USD)).status).toBe("complete")

    const badTotal = validateTable(table([["10.1", "11"], ["20.2", "21"], ["30.3", "32"], ["70.6", "64"]], USD))
    expect(badTotal.status).toBe("partial")
    expect(badTotal.warnings).toEqual(["subtotal_mismatch:r4c1"])

    // a percent column is not additive; an unflagged last row is not a total: neither is summed
    expect(validateTable(table([["10", "11"], ["20", "21"], ["30", "32"], ["99", "64"]], PCT)).status).toBe("complete")
    expect(validateTable(table([["10.1", "11"], ["20.2", "21"], ["30.3", "32"], ["99", "64"]], USD, false)).status).toBe("complete")

    const headerless = { ...good, cells: good.cells.map((c) => (c.id === "t.r2c2" ? { ...c, colHeaderIds: [] } : c)) }
    expect(validateTable(headerless)).toEqual({ status: "partial", warnings: ["header_coverage:r2c2"] })

    const holed = { ...good, cells: good.cells.filter((c) => c.id !== "t.r3c1") }
    expect(validateTable(holed)).toEqual({ status: "figures_only", warnings: ["grid_inconsistent"] })

    expect(validateChart(chart(axis([0, 5, 10, 15], 0.4)), { maxResidualPx: 2 })).toEqual({ status: "complete", warnings: [] })
    expect(validateChart(chart(axis([0, 5, 3, 15], 0.4)), { maxResidualPx: 2 })).toEqual({ status: "partial", warnings: ["ticks_not_monotone:y_left"] })
    expect(validateChart(chart(axis([0, 5, 10, 15], 6)), { maxResidualPx: 2 })).toEqual({ status: "partial", warnings: ["calibration_residual:y_left"] })
  })
})
