import type { CanonicalBox, CanonicalTable } from "../../canonical/page.schema"
import type { Id } from "../../ids"

export interface TablePart {
  readonly itemVersionId: Id<"itv">
  readonly pageNo: number
  readonly bbox: CanonicalBox
  readonly table: CanonicalTable
}

const headerTexts = (t: CanonicalTable): string =>
  t.cells.filter((c) => c.row < t.headerRows).map((c) => `${String(c.col)}:${c.text}`).join("|")

// A table that is the last item on its page continues into the first table on the next page when
// the columns match and the next part repeats the header (or has none).
function continues(a: TablePart, b: TablePart, parts: readonly TablePart[]): boolean {
  if (b.pageNo !== a.pageNo + 1 || a.table.nCols !== b.table.nCols) return false
  if (parts.some((p) => p.pageNo === a.pageNo && p.bbox.y > a.bbox.y)) return false
  if (parts.some((p) => p.pageNo === b.pageNo && p.bbox.y < b.bbox.y)) return false
  return b.table.headerRows === 0 || headerTexts(a.table) === headerTexts(b.table)
}

export function linkContinuations(parts: readonly TablePart[]): CanonicalTable[] {
  const ordered = parts.toSorted((a, b) => a.pageNo - b.pageNo || a.bbox.y - b.bbox.y)
  const from = new Map<Id<"itv">, Id<"itv">>()
  const to = new Map<Id<"itv">, Id<"itv">>()
  for (let i = 0; i + 1 < ordered.length; i += 1) {
    const [a, b] = [ordered[i], ordered[i + 1]]
    if (!continues(a, b, ordered)) continue
    to.set(a.itemVersionId, b.itemVersionId)
    from.set(b.itemVersionId, a.itemVersionId)
  }
  return parts.map((p) => ({ ...p.table, continuesFrom: from.get(p.itemVersionId) ?? null, continuesTo: to.get(p.itemVersionId) ?? null }))
}
