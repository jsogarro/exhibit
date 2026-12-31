import type { Figures } from "./api"
import { MetaField } from "./MetaField"

export function figureRows(data?: Figures) {
  const chart = data?.chart?.series.flatMap(series => series.observations.map(point => ({
    label: series.name + " · " + String(point.x.label ?? point.x.value), value: point.yText ?? String(point.y ?? "—"),
    status: statusText(point.status, point.error_abs), target: new URLSearchParams({ observationId: point.id }).toString(),
  })))
  return chart ?? data?.table?.cells.map(cell => ({
    label: "Row " + String(cell.row + 1) + ", column " + String(cell.col + 1), value: cell.text,
    status: statusText(cell.status ?? "unresolved"), target: new URLSearchParams({ cellId: cell.id }).toString(),
  })) ?? []
}

function statusText(status: string, error?: number | null) {
  if (status !== "interpolated") return status
  return typeof error === "number" ? "estimated ±" + String(error) : "estimated"
}

export function FigureRows({ data, open }: { data?: Figures; open: (target: string) => void }) {
  const rows = figureRows(data)
  if (!rows.length) return null
  return <section><h3>{data?.table ? "Figures in this table" : "Figures in this chart"}</h3><dl>
    {rows.map(row => <MetaField key={row.target} label={row.label} value={row.value + " · " + row.status} target={row.target} open={open} />)}
  </dl></section>
}
