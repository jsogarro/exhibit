import type { Id } from "../ids"
import { CanonicalManifestSchema, type CanonicalManifest } from "./manifest.schema"
import {
  CanonicalPageSchema,
  MODEL_PROVENANCE_METHODS,
  type CanonicalBox,
  type CanonicalCell,
  type CanonicalChart,
  type CanonicalItem,
  type CanonicalObservation,
  type CanonicalPage,
  type CanonicalProvenance,
  type CanonicalTable,
} from "./page.schema"

export interface CanonicalValidationIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export type CanonicalValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly CanonicalValidationIssue[] }

export class CanonicalValidationError extends Error {
  readonly code = "canonical_validation_failed"
  readonly issues: readonly CanonicalValidationIssue[]

  constructor(issues: readonly CanonicalValidationIssue[]) {
    super(`Canonical validation failed: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`)
    this.name = "CanonicalValidationError"
    this.issues = issues
  }
}

function isBoxInsidePage(box: CanonicalBox): boolean {
  return (
    box.x >= 0 && box.y >= 0 && box.w > 0 && box.h > 0 &&
    box.x + box.w <= 1 + 1e-9 && box.y + box.h <= 1 + 1e-9
  )
}

function validateProvenanceAndBox(params: {
  readonly pathPrefix: string
  readonly bbox: CanonicalBox | null | undefined
  readonly prov: CanonicalProvenance | null | undefined
  readonly issues: CanonicalValidationIssue[]
}): void {
  const { pathPrefix, bbox, prov, issues } = params
  if (!bbox) {
    issues.push({ path: `${pathPrefix}.bbox`, code: "missing_bbox", message: "value-bearing datum requires bbox" })
  } else if (!isBoxInsidePage(bbox)) {
    issues.push({ path: `${pathPrefix}.bbox`, code: "bbox_out_of_bounds", message: "bbox must lie within [0,1] page bounds" })
  }
  if (!prov?.method) {
    issues.push({ path: `${pathPrefix}.prov.method`, code: "missing_prov_method", message: "value-bearing datum requires prov.method" })
    return
  }
  if (MODEL_PROVENANCE_METHODS.has(prov.method)) {
    if (!prov.callId) issues.push({ path: `${pathPrefix}.prov.callId`, code: "missing_model_call_id", message: "model provenance requires callId" })
    if (!prov.ruleId) issues.push({ path: `${pathPrefix}.prov.ruleId`, code: "missing_model_rule_id", message: "model provenance requires ruleId" })
    if (!prov.modelActual) issues.push({ path: `${pathPrefix}.prov.modelActual`, code: "missing_model_actual", message: "model provenance requires modelActual" })
  }
}

function validateTableCell(params: {
  readonly cell: CanonicalCell
  readonly table: CanonicalTable
  readonly cellIds: ReadonlySet<string>
  readonly pathPrefix: string
  readonly issues: CanonicalValidationIssue[]
}): void {
  const { cell, table, cellIds, pathPrefix, issues } = params
  if (cell.row + cell.rowSpan > table.nRows || cell.col + cell.colSpan > table.nCols) {
    issues.push({ path: pathPrefix, code: "cell_out_of_bounds", message: `cell (${String(cell.row)},${String(cell.col)}) exceeds table dimensions ${String(table.nRows)}x${String(table.nCols)}` })
  }
  for (const hId of [...cell.rowHeaderIds, ...cell.colHeaderIds]) {
    if (!cellIds.has(hId)) {
      issues.push({ path: pathPrefix, code: "unresolved_header_ref", message: `header reference "${hId}" not found in table cells` })
    }
  }
  if (cell.value !== null) {
    validateProvenanceAndBox({ pathPrefix, bbox: cell.bbox, prov: cell.prov, issues })
  }
}

function validateTable(table: CanonicalTable, itemPath: string, issues: CanonicalValidationIssue[]): void {
  const cellIds = new Set(table.cells.map((c) => c.id))
  for (let i = 0; i < table.cells.length; i += 1) {
    validateTableCell({ cell: table.cells[i], table, cellIds, pathPrefix: `${itemPath}.table.cells[${String(i)}]`, issues })
  }
}

function validateObservation(params: {
  readonly obs: CanonicalObservation
  readonly axisIds: ReadonlySet<string>
  readonly obsPath: string
  readonly issues: CanonicalValidationIssue[]
}): void {
  const { obs, axisIds, obsPath, issues } = params
  if (!axisIds.has(obs.axisId)) {
    issues.push({ path: `${obsPath}.axisId`, code: "unresolved_axis_ref", message: `observation axisId "${obs.axisId}" does not match any chart axis` })
  }
  if (obs.y !== null || obs.status !== "unresolved") {
    validateProvenanceAndBox({ pathPrefix: obsPath, bbox: obs.bbox, prov: obs.prov, issues })
  }
}

function validateChart(chart: CanonicalChart, itemPath: string, issues: CanonicalValidationIssue[]): void {
  const axisIds = new Set(chart.axes.map((a) => a.id))
  for (let sIdx = 0; sIdx < chart.series.length; sIdx += 1) {
    const ser = chart.series[sIdx]
    const serPath = `${itemPath}.chart.series[${String(sIdx)}]`
    if (!axisIds.has(ser.axisId)) {
      issues.push({ path: `${serPath}.axisId`, code: "unresolved_axis_ref", message: `series axisId "${ser.axisId}" does not match any chart axis` })
    }
    for (let oIdx = 0; oIdx < ser.observations.length; oIdx += 1) {
      validateObservation({ obs: ser.observations[oIdx], axisIds, obsPath: `${serPath}.observations[${String(oIdx)}]`, issues })
    }
  }
}

function validateItem(params: {
  readonly item: CanonicalItem
  readonly pageNo: number
  readonly itemPath: string
  readonly issues: CanonicalValidationIssue[]
}): void {
  const { item, pageNo, itemPath, issues } = params
  if (item.pageNo !== pageNo) {
    issues.push({ path: `${itemPath}.pageNo`, code: "page_no_mismatch", message: `item pageNo ${String(item.pageNo)} does not match page ${String(pageNo)}` })
  }
  if (!isBoxInsidePage(item.bbox)) {
    issues.push({ path: `${itemPath}.bbox`, code: "bbox_out_of_bounds", message: "item bbox must lie within [0,1] page bounds" })
  }
  if (item.kind === "table" && item.table) validateTable(item.table, itemPath, issues)
  if (item.kind === "chart" && item.chart) validateChart(item.chart, itemPath, issues)
}

function mapZodIssues(issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): CanonicalValidationIssue[] {
  return issues.map((i) => ({ path: i.path.join(".") || "$", code: "schema_invalid", message: i.message }))
}

export function validateCanonicalPage(raw: unknown): CanonicalValidationResult<CanonicalPage> {
  const parsed = CanonicalPageSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, errors: mapZodIssues(parsed.error.issues) }
  const page = parsed.data
  const issues: CanonicalValidationIssue[] = []
  if (page.schema !== `cs.extraction.page/${String(page.schemaVersion)}`) {
    issues.push({ path: "schema", code: "schema_version_mismatch", message: `schema "${page.schema}" does not match schemaVersion ${String(page.schemaVersion)}` })
  }
  const seenItemVersions = new Set<string>()
  const seenOrdinals = new Set<number>()
  for (let i = 0; i < page.items.length; i += 1) {
    const item = page.items[i]
    const itemPath = `items[${String(i)}]`
    if (seenItemVersions.has(item.itemVersionId)) issues.push({ path: `${itemPath}.itemVersionId`, code: "duplicate_item_version", message: "duplicate itemVersionId on page" })
    seenItemVersions.add(item.itemVersionId)
    if (seenOrdinals.has(item.ordinal)) issues.push({ path: `${itemPath}.ordinal`, code: "duplicate_ordinal", message: "duplicate item ordinal on page" })
    seenOrdinals.add(item.ordinal)
    validateItem({ item, pageNo: page.pageNo, itemPath, issues })
  }
  return issues.length === 0 ? { ok: true, value: page } : { ok: false, errors: issues }
}

export function assertValidCanonicalPage(raw: unknown): CanonicalPage {
  const result = validateCanonicalPage(raw)
  if (!result.ok) throw new CanonicalValidationError(result.errors)
  return result.value
}

export function validateCanonicalManifest(raw: unknown): CanonicalValidationResult<CanonicalManifest> {
  const parsed = CanonicalManifestSchema.safeParse(raw)
  if (!parsed.success) return { ok: false, errors: mapZodIssues(parsed.error.issues) }
  const manifest = parsed.data
  const issues: CanonicalValidationIssue[] = []
  if (manifest.schema !== `cs.extraction.doc/${String(manifest.schemaVersion)}`) {
    issues.push({ path: "schema", code: "schema_version_mismatch", message: `schema "${manifest.schema}" does not match schemaVersion ${String(manifest.schemaVersion)}` })
  }
  const seenPages = new Set<number>()
  for (let i = 0; i < manifest.pages.length; i += 1) {
    const entry = manifest.pages[i]
    if (seenPages.has(entry.pageNo)) issues.push({ path: `pages[${String(i)}].pageNo`, code: "duplicate_page_no", message: `duplicate pageNo ${String(entry.pageNo)} in manifest` })
    seenPages.add(entry.pageNo)
  }
  return issues.length === 0 ? { ok: true, value: manifest } : { ok: false, errors: issues }
}

export interface CatalogPageIds {
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly items: readonly { readonly itemId: Id<"itm">; readonly itemVersionId: Id<"itv">; readonly seriesIds: readonly Id<"ser">[] }[]
}

function checkItemParity(
  item: CanonicalItem,
  index: number,
  catalogByItv: ReadonlyMap<Id<"itv">, CatalogPageIds["items"][number]>,
): CanonicalValidationIssue[] {
  const issues: CanonicalValidationIssue[] = []
  const cat = catalogByItv.get(item.itemVersionId)
  if (!cat) {
    return [{ path: `items[${String(index)}].itemVersionId`, code: "id_mismatch", message: `itemVersionId ${item.itemVersionId} missing in catalog` }]
  }
  if (cat.itemId !== item.itemId) {
    issues.push({ path: `items[${String(index)}].itemId`, code: "id_mismatch", message: `itemId ${item.itemId} differs from catalog ${cat.itemId}` })
  }
  const canonicalSeriesIds = (item.chart?.series.map((s) => s.id) ?? []).toSorted()
  const catalogSeriesIds = [...cat.seriesIds].toSorted()
  if (canonicalSeriesIds.join(",") !== catalogSeriesIds.join(",")) {
    issues.push({ path: `items[${String(index)}].chart.series`, code: "id_mismatch", message: "series ids differ from catalog" })
  }
  return issues
}

export function validateCatalogIdParity(page: CanonicalPage, catalog: CatalogPageIds): CanonicalValidationResult<true> {
  const issues: CanonicalValidationIssue[] = []
  if (page.workspaceId !== catalog.workspaceId) issues.push({ path: "workspaceId", code: "id_mismatch", message: "canonical workspaceId differs from catalog" })
  if (page.documentId !== catalog.documentId) issues.push({ path: "documentId", code: "id_mismatch", message: "canonical documentId differs from catalog" })
  if (page.documentVersionId !== catalog.documentVersionId) issues.push({ path: "documentVersionId", code: "id_mismatch", message: "canonical documentVersionId differs from catalog" })
  if (page.items.length !== catalog.items.length) {
    issues.push({ path: "items", code: "item_count_mismatch", message: "canonical item count differs from catalog" })
    return { ok: false, errors: issues }
  }
  const catalogByItv = new Map(catalog.items.map((i) => [i.itemVersionId, i]))
  for (let i = 0; i < page.items.length; i += 1) {
    issues.push(...checkItemParity(page.items[i], i, catalogByItv))
  }
  return issues.length === 0 ? { ok: true, value: true } : { ok: false, errors: issues }
}
