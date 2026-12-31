import type { CanonicalAxis, CanonicalCell, CanonicalChart, CanonicalTable } from "../../canonical/page.schema"

export interface ValidationResult {
  readonly status: "complete" | "partial" | "figures_only"
  readonly warnings: readonly string[]
}

const ADDITIVE_KINDS = new Set(["currency", "count", "other"])
const at = (c: CanonicalCell): string => `r${String(c.row)}c${String(c.col)}`

function gridConsistent(table: CanonicalTable): boolean {
  const covered = new Map<string, number>()
  for (const c of table.cells) {
    for (let r = c.row; r < c.row + c.rowSpan; r += 1) {
      for (let k = c.col; k < c.col + c.colSpan; k += 1) covered.set(`${String(r)}:${String(k)}`, (covered.get(`${String(r)}:${String(k)}`) ?? 0) + 1)
    }
  }
  return covered.size === table.nRows * table.nCols && [...covered.values()].every((n) => n === 1)
}

const lastDigit = (text: string): number => 10 ** -(/\.(\d+)/.exec(text)?.[1].length ?? 0)

// Only rows flagged isTotal are summed, and only over constituents that share an additive unit (PA H2, PF T18).
function subtotalMismatches(table: CanonicalTable): string[] {
  const body = table.cells.filter((c) => !c.isHeader && c.value !== null)
  const out: string[] = []
  for (const total of body.filter((c) => c.isTotal)) {
    const unit = total.unit
    if (!unit || !ADDITIVE_KINDS.has(unit.kind)) continue
    const previousTotal = Math.max(-1, ...body.filter((c) => c.isTotal && c.col === total.col && c.row < total.row).map((c) => c.row))
    const parts = body.filter((c) => c.col === total.col && !c.isTotal && c.row > previousTotal && c.row < total.row)
    if (parts.length === 0 || parts.some((p) => p.unit?.symbol !== unit.symbol || p.unit.scale !== unit.scale)) continue
    const sum = parts.reduce((s, p) => s + (p.value ?? 0), 0)
    const tolerance = parts.reduce((s, p) => s + lastDigit(p.text), 0) + 1e-9
    if (Math.abs(sum - (total.value ?? 0)) > tolerance) out.push(`subtotal_mismatch:${at(total)}`)
  }
  return out
}

export function validateTable(table: CanonicalTable): ValidationResult {
  if (!gridConsistent(table)) return { status: "figures_only", warnings: ["grid_inconsistent"] }
  const warnings = [
    ...table.cells.filter((c) => !c.isHeader && c.value !== null && c.colHeaderIds.length === 0).map((c) => `header_coverage:${at(c)}`),
    ...subtotalMismatches(table),
  ]
  return { status: warnings.length === 0 ? "complete" : "partial", warnings }
}

function ticksMonotone(axis: CanonicalAxis): boolean {
  const along = axis.role === "x" || axis.role === "x_secondary" ? "x" : "y"
  const values = axis.ticks.filter((t) => t.value !== null).toSorted((a, b) => a.bbox[along] - b.bbox[along]).map((t) => t.value ?? 0)
  const steps = values.slice(1).map((v, i) => v - values[i])
  return steps.every((d) => d > 0) || steps.every((d) => d < 0)
}

export function validateChart(chart: CanonicalChart, opts: { readonly maxResidualPx: number }): ValidationResult {
  const warnings: string[] = []
  for (const axis of chart.axes) {
    if (!ticksMonotone(axis)) warnings.push(`ticks_not_monotone:${axis.id}`)
    if (axis.calibration && axis.calibration.residualPx > opts.maxResidualPx) warnings.push(`calibration_residual:${axis.id}`)
  }
  return { status: warnings.length === 0 ? "complete" : "partial", warnings }
}
