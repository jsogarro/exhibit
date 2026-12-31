import { z } from "zod"

import type { CanonicalCell, CanonicalProvenance, CanonicalTable, CanonicalUnit } from "../../canonical/page.schema"
import { parseNumber } from "../numbers"
import type { TextGrid } from "./grid"
import { periodFromHeaders } from "./period"

// The only thing the model decides for a table (`extract.table.cells`): which rows and columns are headers, and their spans.
export const HeaderSpansSchema = z
  .object({
    headerRows: z.number().int().nonnegative(),
    headerCols: z.number().int().nonnegative(),
    spans: z.array(z.object({
      row: z.number().int().nonnegative(),
      col: z.number().int().nonnegative(),
      rowSpan: z.number().int().positive(),
      colSpan: z.number().int().positive(),
    }).strict()),
  })
  .strict()
export type HeaderSpans = z.infer<typeof HeaderSpansSchema>

const TOTAL_RE = /^(?:total|sum|grand total)\b/i
const cellId = (r: number, c: number): string => `r${String(r)}c${String(c)}`


type Span = HeaderSpans["spans"][number]
interface Owner { readonly r: number; readonly c: number; readonly rowSpan: number; readonly colSpan: number }
interface TableView {
  readonly grid: TextGrid
  readonly owner: ReadonlyMap<string, Owner>
  readonly headerRows: number
  readonly headerCols: number
}
interface CellContext {
  readonly unit: CanonicalUnit | null
  readonly unitNote: string | null
  readonly prov: CanonicalProvenance
}

// Marks every grid cell under the span as taken; false when one was already taken.
function claimCells(covered: Set<string>, s: Span): boolean {
  for (let r = s.row; r < s.row + s.rowSpan; r += 1) {
    for (let c = s.col; c < s.col + s.colSpan; c += 1) {
      const id = cellId(r, c)
      if (covered.has(id)) return false
      covered.add(id)
    }
  }
  return true
}

const spanInside = (s: Span, nRows: number, nCols: number): boolean => s.row + s.rowSpan <= nRows && s.col + s.colSpan <= nCols
const spanTouchesHeader = (s: Span, h: HeaderSpans): boolean => s.row < h.headerRows || s.col < h.headerCols

function spansValid(h: HeaderSpans, nRows: number, nCols: number): boolean {
  if (h.headerRows >= nRows || h.headerCols >= nCols) return false
  const covered = new Set<string>()
  return h.spans.every((s) => spanInside(s, nRows, nCols) && spanTouchesHeader(s, h) && claimCells(covered, s))
}

export type AssembleResult =
  | { readonly ok: true; readonly table: CanonicalTable }
  | { readonly ok: false; readonly reason: "invalid_header_spans" }

// Defaults go in first so the map keeps grid order; spans then overwrite their cells in place.
function buildOwners(grid: TextGrid, spans: readonly Span[]): Map<string, Owner> {
  const owner = new Map<string, Owner>()
  for (let r = 0; r < grid.rows.length; r += 1) {
    for (let c = 0; c < grid.nCols; c += 1) owner.set(cellId(r, c), { r, c, rowSpan: 1, colSpan: 1 })
  }
  for (const s of spans) {
    for (let r = s.row; r < s.row + s.rowSpan; r += 1) {
      for (let c = s.col; c < s.col + s.colSpan; c += 1) owner.set(cellId(r, c), { r: s.row, c: s.col, rowSpan: s.rowSpan, colSpan: s.colSpan })
    }
  }
  return owner
}

function textAt(grid: TextGrid, o: Owner): string {
  const parts: string[] = []
  for (let r = o.r; r < o.r + o.rowSpan; r += 1) {
    for (let c = o.c; c < o.c + o.colSpan; c += 1) {
      const t = grid.rows[r][c]?.text
      if (t) parts.push(t)
    }
  }
  return parts.join(" ")
}

function headerId(view: TableView, r: number, c: number): string | null {
  const o = view.owner.get(cellId(r, c))
  return o && textAt(view.grid, o) !== "" ? cellId(o.r, o.c) : null
}

function headerTexts(view: TableView, ids: readonly string[]): string[] {
  return ids.map((id) => {
    const o = view.owner.get(id)
    return o ? textAt(view.grid, o) : ""
  })
}

const distinctHeaderIds = (n: number, at: (i: number) => string | null): string[] => [...new Set(Array.from({ length: n }, (_, i) => at(i)).filter((x) => x !== null))]

function buildCell(view: TableView, o: Owner, ctx: CellContext): CanonicalCell {
  const text = textAt(view.grid, o)
  const isHeader = o.r < view.headerRows || o.c < view.headerCols
  const rowHeaderIds = isHeader ? [] : distinctHeaderIds(view.headerCols, (c) => headerId(view, o.r, c))
  const colHeaderIds = isHeader ? [] : distinctHeaderIds(view.headerRows, (r) => headerId(view, r, o.c))
  const p = isHeader ? null : parseNumber(text)
  const hasValue = (p?.value ?? null) !== null
  return {
    id: cellId(o.r, o.c), row: o.r, col: o.c, rowSpan: o.rowSpan, colSpan: o.colSpan, text,
    value: p?.value ?? null, sign: p?.sign ?? "na",
    unit: hasValue ? (p?.unit ?? ctx.unit) : null,
    rowHeaderIds, colHeaderIds,
    period: isHeader ? null : (periodFromHeaders(headerTexts(view, colHeaderIds)) ?? periodFromHeaders(headerTexts(view, rowHeaderIds))),
    isHeader,
    isTotal: TOTAL_RE.test(headerTexts(view, rowHeaderIds).join(" ")),
    isEstimateInSource: p?.estimate ?? false,
    footnoteRefs: [],
    bbox: view.grid.rows[o.r][o.c]?.box ?? null,
    ...(hasValue ? { status: "labelled" as const, textLayer: "match" as const, prov: ctx.prov } : {}),
  }
}

// Values, signs, units, periods and header links are computed here from the text layer; the model output only shapes headers.
export function assembleTable(grid: TextGrid, rawSpans: unknown, ctx: CellContext): AssembleResult {
  const parsed = HeaderSpansSchema.safeParse(rawSpans)
  const nRows = grid.rows.length
  if (!parsed.success || !spansValid(parsed.data, nRows, grid.nCols)) return { ok: false, reason: "invalid_header_spans" }
  const { headerRows, headerCols, spans } = parsed.data
  const owner = buildOwners(grid, spans)
  const view: TableView = { grid, owner, headerRows, headerCols }
  const anchors = [...new Map([...owner.values()].map((o) => [cellId(o.r, o.c), o])).values()]
  return {
    ok: true,
    table: { nRows, nCols: grid.nCols, headerRows, headerCols, unitNote: ctx.unitNote, extractionMethod: "text_layer", cells: anchors.map((o) => buildCell(view, o, ctx)) },
  }
}
