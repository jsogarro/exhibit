import type { CanonicalSeries, CanonicalUnit } from "../../domain/canonical/page.schema"
import { formatValue } from "../../domain/answer/release"
import { SCALES, type Unit } from "../../domain/answer/draft.schema"
import type { ItemCitationFields } from "../../domain/export/citation"
import { expandUnits } from "../../domain/speech/spoken-form"
import type { ItemDataPayload } from "../items/data"

function amount(value: number, unit: CanonicalUnit | null | undefined, estimated: boolean) {
  const scale = (Object.keys(SCALES) as Unit["scale"][]).find((key) => SCALES[key] === unit?.scale) ?? "one"
  const kind = unit?.kind
  const numericUnit: Unit = {
    scale,
    kind: kind === "currency" || kind === "bp" || kind === "percent" ? kind : "number",
    currency: unit?.currency,
  }
  const text = expandUnits(formatValue(value, numericUnit, false))
  return estimated ? "about " + text + ", estimated from the chart" : text
}

function describeSeries(series: CanonicalSeries, unit: CanonicalUnit | null | undefined) {
  const points = series.observations.flatMap((p) =>
    p.y === null || p.status === "unresolved"
      ? []
      : [{ value: p.y, label: String(p.x.label ?? p.x.value), estimate: p.status === "interpolated" }],
  )
  if (!points.length) return []
  const labelled = points.filter((p) => !p.estimate)
  const endpoints = labelled.length ? labelled : points
  const first = endpoints[0]
  const last = endpoints[endpoints.length - 1]
  const lines = [...new Set([first, last])].map(
    (p) => series.name + ", " + p.label + ": " + amount(p.value, unit, p.estimate),
  )
  if (points.length === 1) return lines
  const min = points.reduce((a, b) => (a.value <= b.value ? a : b))
  const max = points.reduce((a, b) => (a.value >= b.value ? a : b))
  lines.push(
    "Minimum: " + amount(min.value, unit, min.estimate),
    "Maximum: " + amount(max.value, unit, max.estimate),
  )
  if (first !== last) {
    const change = amount(last.value - first.value, unit, first.estimate || last.estimate)
    lines.push("Change: " + change.replace(/\bpercent\b/, "percentage points"))
  }
  return lines
}

export function itemSummary(
  item: Pick<ItemDataPayload, "title"> & Partial<Pick<ItemDataPayload, "chart" | "table">>,
  source: Pick<ItemCitationFields, "publisher" | "documentTitle" | "pageNo">,
) {
  const lines = [item.title]
  for (const series of item.chart?.series ?? []) {
    const unit = series.unit ?? item.chart?.axes.find((axis) => axis.id === series.axisId)?.unit
    lines.push(...describeSeries(series, unit))
  }
  const cells = item.table?.cells ?? []
  const byId = new Map(cells.filter((c) => c.isHeader).map((c) => [c.id, c.text]))
  for (const cell of cells) {
    if (cell.isHeader || cell.value === null || !cell.status || cell.status === "unresolved") continue
    const headers = [...cell.rowHeaderIds, ...cell.colHeaderIds].map((id) => byId.get(id))
    lines.push(
      [...headers.filter(Boolean), amount(cell.value, cell.unit, cell.status === "interpolated")].join(", "),
    )
  }
  lines.push("Source: " + (source.publisher ?? source.documentTitle) + ", page " + String(source.pageNo))
  return lines.join(". ") + "."
}
