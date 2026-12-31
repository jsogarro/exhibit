import type { CanonicalChart, CanonicalTable, CanonicalUnit } from "../canonical/page.schema"
import type { ItemCitation } from "./citation"

export const FORMULA_LEADING_CHARS: ReadonlySet<string> = new Set(["=", "+", "-", "@", "\t", "\r"])

export function sanitizeSpreadsheetCell(raw: string): string {
  return raw.length > 0 && FORMULA_LEADING_CHARS.has(raw[0]) ? `'${raw}` : raw
}

const SCALE_WORDS: Readonly<Record<number, string>> = {
  1: "",
  1e3: "thousands",
  1e6: "millions",
  1e9: "billions",
  1e12: "trillions",
}

function formatUnit(unit: CanonicalUnit | null | undefined, fallback?: string | null): string {
  if (!unit) return fallback?.trim() ?? ""
  const scaleWord = SCALE_WORDS[unit.scale]
  const prefix = unit.currency && unit.symbol !== unit.currency ? `${unit.currency} ${unit.symbol}` : unit.symbol
  return [prefix, scaleWord].filter((s) => s.length > 0).join(" ").trim()
}

function quoteCell(value: string, delimiter: "," | "\t"): string {
  const needsQuote = value.includes(delimiter) || value.includes('"') || value.includes("\n") || value.includes("\r")
  return needsQuote ? `"${value.replaceAll('"', '""')}"` : value
}

function serializeRows(rows: readonly (readonly string[])[], delimiter: "," | "\t"): string {
  return `${rows.map((r) => r.map((c) => quoteCell(c, delimiter)).join(delimiter)).join("\n")}\n`
}

type CellMap = ReadonlyMap<string, CanonicalTable["cells"][number]>

function collectHeaderText(cellMap: CellMap, headerRows: number, col: number): string {
  const parts: string[] = []
  for (let r = 0; r < headerRows; r += 1) {
    const text = cellMap.get(`${String(r)}:${String(col)}`)?.text.trim()
    if (text) parts.push(text)
  }
  return parts.join(" / ")
}

function resolveColumnMeta(table: CanonicalTable, cellMap: CellMap, col: number): { readonly period: string | null; readonly unit: string } {
  const headerRows = Math.max(1, table.headerRows)
  let period: string | null = null
  for (let r = 0; r < headerRows; r += 1) {
    period ??= cellMap.get(`${String(r)}:${String(col)}`)?.period?.label ?? null
  }
  let unit = ""
  for (const cell of table.cells) {
    if (cell.col !== col || cell.row < headerRows) continue
    period ??= cell.period?.label ?? null
    if (!unit) unit = formatUnit(cell.unit, table.unitNote)
  }
  return { period, unit: unit || (table.unitNote?.trim() ?? "") }
}

function buildTableColumnHeaders(table: CanonicalTable, cellMap: CellMap) {
  const headerRows = Math.max(1, table.headerRows)
  const headerCols = Math.max(1, table.headerCols)
  const maxCol = table.cells.reduce((acc, c) => Math.max(acc, c.col), table.nCols - 1)
  const headers: string[] = []
  for (let c = 0; c < headerCols; c += 1) {
    headers.push(sanitizeSpreadsheetCell(collectHeaderText(cellMap, headerRows, c) || `Column ${String(c + 1)}`))
  }
  const dataColIndices: number[] = []
  for (let c = headerCols; c <= maxCol; c += 1) {
    dataColIndices.push(c)
    const baseLabel = collectHeaderText(cellMap, headerRows, c) || `Col ${String(c + 1)}`
    const { period, unit } = resolveColumnMeta(table, cellMap, c)
    const meta = [period && !baseLabel.includes(period) ? period : "", unit].filter((s) => s.length > 0)
    const fullHeader = meta.length > 0 ? `${baseLabel} (${meta.join(", ")})` : baseLabel
    headers.push(sanitizeSpreadsheetCell(fullHeader), sanitizeSpreadsheetCell(`${baseLabel} status`))
  }
  return { headerCols, headerRows, dataColIndices, headers }
}

function formatTableCellValue(cell: CanonicalTable["cells"][number] | undefined): string {
  if (!cell) return ""
  if (cell.text.length > 0) return cell.text
  return cell.value === null ? "" : String(cell.value)
}

function buildTableDataRow(opts: {
  readonly cellMap: CellMap
  readonly rowIndex: number
  readonly headerCols: number
  readonly dataColIndices: readonly number[]
}): string[] | null {
  const { cellMap, rowIndex, headerCols, dataColIndices } = opts
  const maxCol = Math.max(headerCols - 1, ...(dataColIndices.length > 0 ? dataColIndices : [0]))
  let hasCell = false
  for (let c = 0; c <= maxCol; c += 1) {
    if (cellMap.has(`${String(rowIndex)}:${String(c)}`)) {
      hasCell = true
      break
    }
  }
  if (!hasCell) return null

  const rowOut: string[] = []
  for (let c = 0; c < headerCols; c += 1) {
    rowOut.push(sanitizeSpreadsheetCell(cellMap.get(`${String(rowIndex)}:${String(c)}`)?.text ?? ""))
  }
  for (const c of dataColIndices) {
    const cell = cellMap.get(`${String(rowIndex)}:${String(c)}`)
    rowOut.push(sanitizeSpreadsheetCell(formatTableCellValue(cell)), cell?.status ?? "unresolved")
  }
  return rowOut
}

export function exportTableToDelimited(table: CanonicalTable, citation: ItemCitation, format: "csv" | "tsv"): string {
  const delimiter: "," | "\t" = format === "tsv" ? "\t" : ","
  const cellMap = new Map(table.cells.map((c) => [`${String(c.row)}:${String(c.col)}`, c] as const))
  const { headerCols, headerRows, dataColIndices, headers } = buildTableColumnHeaders(table, cellMap)
  const maxRow = table.cells.reduce((acc, c) => Math.max(acc, c.row), table.nRows - 1)
  const rows: string[][] = [[...headers]]
  for (let r = headerRows; r <= maxRow; r += 1) {
    const rowOut = buildTableDataRow({ cellMap, rowIndex: r, headerCols, dataColIndices })
    if (rowOut) rows.push(rowOut)
  }
  rows.push(["Source", sanitizeSpreadsheetCell(citation.text)])
  return serializeRows(rows, delimiter)
}

function buildChartXHeader(chart: CanonicalChart): string {
  const xAxis = chart.axes.find((a) => a.role === "x")
  const hasPeriods = chart.series.some((s) => s.observations.some((o) => o.x.kind === "time" || Boolean(o.x.period)))
  const base = xAxis?.label.trim() ?? ""
  const fallback = hasPeriods ? "Period" : "X"
  const xLabelBase = base.length > 0 ? base : fallback
  const xUnit = formatUnit(xAxis?.unit)
  if (xUnit) return `${xLabelBase} (${xUnit})`
  if (hasPeriods && !/period/i.test(xLabelBase)) return `Period (${xLabelBase})`
  return xLabelBase
}

function indexChartObservations(chart: CanonicalChart) {
  const xOrder: string[] = []
  const xSeen = new Set<string>()
  const seriesByX = chart.series.map((s) => {
    const map = new Map<string, (typeof s.observations)[number]>()
    for (const obs of s.observations) {
      const key = obs.x.period?.label ?? obs.x.label ?? String(obs.x.value)
      if (!xSeen.has(key)) {
        xSeen.add(key)
        xOrder.push(key)
      }
      map.set(key, obs)
    }
    return map
  })
  return { xOrder, seriesByX }
}

function buildChartDataRow(
  xKey: string,
  seriesByX: readonly ReadonlyMap<string, CanonicalChart["series"][number]["observations"][number]>[],
): string[] {
  const rowOut: string[] = [sanitizeSpreadsheetCell(xKey)]
  for (const map of seriesByX) {
    const obs = map.get(xKey)
    if (obs) {
      const valStr = obs.y === null ? (obs.yText ?? "") : String(obs.y)
      rowOut.push(sanitizeSpreadsheetCell(valStr), obs.status)
    } else {
      rowOut.push("", "unresolved")
    }
  }
  return rowOut
}

export function exportChartToDelimited(chart: CanonicalChart, citation: ItemCitation, format: "csv" | "tsv"): string {
  const delimiter: "," | "\t" = format === "tsv" ? "\t" : ","
  const headers: string[] = [sanitizeSpreadsheetCell(buildChartXHeader(chart))]
  for (const s of chart.series) {
    const axis = chart.axes.find((a) => a.id === s.axisId)
    const unitStr = formatUnit(s.unit ?? axis?.unit)
    headers.push(sanitizeSpreadsheetCell(unitStr ? `${s.name} (${unitStr})` : s.name), sanitizeSpreadsheetCell(`${s.name} status`))
  }
  const { xOrder, seriesByX } = indexChartObservations(chart)
  const rows: string[][] = [headers, ...xOrder.map((xKey) => buildChartDataRow(xKey, seriesByX))]
  rows.push(["Source", sanitizeSpreadsheetCell(citation.text)])
  return serializeRows(rows, delimiter)
}
