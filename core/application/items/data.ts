import type {
  CanonicalBox, CanonicalChart, CanonicalItem, CanonicalTable, ObservationStatus,
} from "../../domain/canonical/page.schema"
import type { Id } from "../../domain/ids"
import { VALID_ID_RE } from "../assets/helpers"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import { loadCanonicalItemFromArtifact } from "./citation"

export type ProvenanceBadge = "all_labelled" | "mixed" | "all_interpolated" | "unresolved"

export function computeProvenanceBadge(statuses: readonly ObservationStatus[]): ProvenanceBadge {
  if (statuses.length === 0) return "unresolved"
  const counts = { labelled: 0, interpolated: 0, unresolved: 0 }
  for (const s of statuses) counts[s] += 1
  if (counts.labelled === 0 && counts.interpolated === 0) return "unresolved"
  if (counts.interpolated === 0 && counts.unresolved === 0) return "all_labelled"
  if (counts.labelled === 0 && counts.unresolved === 0) return "all_interpolated"
  return "mixed"
}

export function deriveObservationStatus(inputs: readonly ObservationStatus[]): ObservationStatus {
  if (inputs.length === 0 || inputs.includes("unresolved")) return "unresolved"
  if (inputs.includes("interpolated")) return "interpolated"
  return "labelled"
}

export interface ItemDataPayload {
  readonly itemId: Id<"itm">; readonly itemVersionId: Id<"itv">; readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv">
  readonly kind: "chart" | "table"; readonly title: string; readonly pageNo: number; readonly bbox: CanonicalBox
  readonly cropUrl: string; readonly pageUrl: string; readonly provenanceBadge: ProvenanceBadge
  readonly extractionStatus: "complete" | "partial" | "figures_only"; readonly confidence: "high" | "medium" | "low" | null
  readonly sourceLine: string | null; readonly chart: CanonicalChart | null; readonly table: CanonicalTable | null
}

export interface ItemDataService {
  getItemData(principal: Principal, itemId: Id<"itm">, options?: { readonly versionId?: Id<"itv"> }): Promise<ItemDataPayload | null>
  getCanonicalItem(principal: Principal, itemId: Id<"itm">, options?: { readonly versionId?: Id<"itv"> }): Promise<{ readonly payload: ItemDataPayload; readonly canonical: CanonicalItem | null } | null>
}

interface RawItemDataRow {
  readonly item_id: Id<"itm">; readonly item_version_id: Id<"itv">; readonly document_id: Id<"doc">; readonly document_version_id: Id<"dv">
  readonly status: "staged" | "live" | "superseded"
  readonly page_no: number; readonly kind: "chart" | "table"; readonly title: string
  readonly bbox_x: number | null; readonly bbox_y: number | null; readonly bbox_w: number | null; readonly bbox_h: number | null
  readonly extraction_status: "complete" | "partial" | "figures_only" | null
  readonly confidence: "high" | "medium" | "low" | null; readonly provenance_badge: ProvenanceBadge | null
  readonly page_asset_id: Id<"ast"> | null; readonly artifact_blob_sha256: string | null
  readonly artifact_blob_size: number | null; readonly artifact_blob_mime: string | null
}

const ITEM_DATA_SELECT = `
  select iv.item_id, iv.id as item_version_id, dv.document_id, iv.document_version_id, iv.status,
         iv.page_no, iv.kind, iv.title, iv.bbox_x, iv.bbox_y, iv.bbox_w, iv.bbox_h,
         iv.extraction_status, iv.confidence, iv.provenance_badge,
         (select a.id from asset a where a.workspace_id = iv.workspace_id and a.document_version_id = iv.document_version_id and a.kind = 'page' and a.page_no = iv.page_no limit 1) as page_asset_id,
         ea.blob_sha256 as artifact_blob_sha256, ab.size_bytes as artifact_blob_size, ab.mime as artifact_blob_mime
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no
  left join extraction_artifact ea on ea.workspace_id = p.workspace_id and ea.id = p.artifact_id
  left join blob ab on ab.workspace_id = ea.workspace_id and ab.sha256 = ea.blob_sha256`

const normalizeStatus = (raw: string | null | undefined): ObservationStatus => {
  if (raw === "labelled" || raw === "reported") return "labelled"
  if (raw === "interpolated" || raw === "reconstructed" || raw === "estimated") return "interpolated"
  return "unresolved"
}

const parseJsonStringList = (raw: string | null): string[] => {
  if (!raw) return []
  const parsed = JSON.parse(raw) as unknown
  return Array.isArray(parsed) ? parsed.map(String) : []
}

const validUnitScale = (s: number | null): 1 | 1e3 | 1e6 | 1e9 | 1e12 =>
  s === 1e3 || s === 1e6 || s === 1e9 || s === 1e12 ? s : 1

const optionalBox = (r: { readonly bbox_x: number | null; readonly bbox_y: number | null; readonly bbox_w: number | null; readonly bbox_h: number | null }): CanonicalBox | null =>
  r.bbox_x === null || r.bbox_y === null || r.bbox_w === null || r.bbox_h === null
    ? null
    : { x: r.bbox_x, y: r.bbox_y, w: r.bbox_w, h: r.bbox_h }

interface RawCellRow {
  r: number; c: number; rowspan: number; colspan: number; is_header: number; is_total: number; is_estimate_in_source: number
  text: string; num: number | null; sign: "pos" | "neg" | "zero" | "na" | null; unit: string | null; scale: number | null
  period_label: string | null; footnotes_json: string | null; row_header_ids_json: string | null; col_header_ids_json: string | null
  text_layer: "match" | "mismatch" | "no_text_layer" | null; bbox_x: number | null; bbox_y: number | null; bbox_w: number | null; bbox_h: number | null; status: string
}

const mapProjectedCell = (itemVersionId: Id<"itv">, c: RawCellRow): CanonicalTable["cells"][number] => ({
  id: `${itemVersionId}.r${String(c.r)}c${String(c.c)}`, row: c.r, col: c.c, rowSpan: c.rowspan, colSpan: c.colspan,
  text: c.text, value: c.num, sign: c.sign ?? "na",
  unit: c.unit ? { symbol: c.unit, scale: validUnitScale(c.scale), kind: "other" } : null,
  rowHeaderIds: parseJsonStringList(c.row_header_ids_json), colHeaderIds: parseJsonStringList(c.col_header_ids_json),
  period: c.period_label ? { end: c.period_label, granularity: "point", label: c.period_label } : null,
  isHeader: c.is_header === 1, isTotal: c.is_total === 1, isEstimateInSource: c.is_estimate_in_source === 1,
  footnoteRefs: parseJsonStringList(c.footnotes_json),
  bbox: optionalBox(c), status: normalizeStatus(c.status), textLayer: c.text_layer,
})

function loadProjectedTable(db: SqlDbLike, workspaceId: Id<"ws">, itemVersionId: Id<"itv">): CanonicalTable | null {
  const tbl = db.prepare("select n_rows, n_cols, header_rows, header_cols, unit_note, extraction_method from data_table where workspace_id = ? and item_version_id = ?")
    .get(workspaceId, itemVersionId) as { n_rows: number; n_cols: number; header_rows: number; header_cols: number; unit_note: string | null; extraction_method: CanonicalTable["extractionMethod"] } | undefined
  if (!tbl) return null
  const cells = db.prepare(
    `select r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source, text, num, sign, unit, scale, period_label,
            footnotes_json, row_header_ids_json, col_header_ids_json, text_layer, bbox_x, bbox_y, bbox_w, bbox_h, status
     from table_cell where workspace_id = ? and item_version_id = ? order by r asc, c asc`,
  ).all(workspaceId, itemVersionId) as RawCellRow[]
  return {
    nRows: tbl.n_rows, nCols: tbl.n_cols, headerRows: tbl.header_rows, headerCols: tbl.header_cols,
    unitNote: tbl.unit_note, extractionMethod: tbl.extraction_method, continuesFrom: null, continuesTo: null,
    cells: cells.map((c) => mapProjectedCell(itemVersionId, c)),
  }
}

interface RawObsRow {
  x_ord: number; x_label: string; x_time: string | null; x_num: number | null
  y_num: number | null; y_text: string | null; y_low: number | null; y_high: number | null
  status: string; error_abs: number | null; error_basis: "pixel_resolution" | "calibration_residual" | "model_estimate" | null
  text_layer: "match" | "mismatch" | "no_text_layer" | null; src_x: number | null; src_y: number | null
}

function resolveObsX(o: RawObsRow): { readonly kind: "time" | "number" | "category"; readonly value: string | number; readonly label: string } {
  if (o.x_time) return { kind: "time", value: o.x_time, label: o.x_label }
  if (o.x_num !== null) return { kind: "number", value: o.x_num, label: o.x_label }
  return { kind: "category", value: o.x_label, label: o.x_label }
}

const mapProjectedObs = (idPrefix: string, axisId: string, o: RawObsRow): CanonicalChart["series"][number]["observations"][number] => ({
  id: `${idPrefix}.${String(o.x_ord)}`, x: resolveObsX(o), y: o.y_num, yText: o.y_text,
  ...(o.y_low === null ? {} : { yLow: o.y_low }), ...(o.y_high === null ? {} : { yHigh: o.y_high }),
  status: normalizeStatus(o.status), error_abs: o.error_abs, error_basis: o.error_basis, textLayer: o.text_layer,
  axisId, bbox: o.src_x === null || o.src_y === null ? null : { x: o.src_x, y: o.src_y, w: 0.02, h: 0.02 },
})

function loadProjectedChart(db: SqlDbLike, workspaceId: Id<"ws">, itemVersionId: Id<"itv">): CanonicalChart | null {
  const ch = db.prepare("select chart_type, panel_count, stacking, x_kind, extraction_method, precision_note from chart where workspace_id = ? and item_version_id = ?")
    .get(workspaceId, itemVersionId) as { chart_type: CanonicalChart["chartType"]; panel_count: number; stacking: CanonicalChart["stacking"]; x_kind: CanonicalChart["xKind"]; extraction_method: CanonicalChart["extractionMethod"]; precision_note: string | null } | undefined
  if (!ch) return null
  const axes = (db.prepare("select axis_id, role, panel, label, unit, scale, min_value, max_value from chart_axis where workspace_id = ? and item_version_id = ?")
    .all(workspaceId, itemVersionId) as { axis_id: string; role: "x" | "x_secondary" | "y_left" | "y_right"; panel: number; label: string; unit: string | null; scale: "linear" | "log" | "inverted" | "categorical" | "time"; min_value: number | null; max_value: number | null }[])
    .map((a) => ({ id: a.axis_id, role: a.role, panel: a.panel, scale: a.scale, label: a.label, unit: a.unit ? { symbol: a.unit, scale: 1 as const, kind: "other" as const } : null, min: a.min_value, max: a.max_value, ticks: [] }))
  const serRows = db.prepare("select id, ordinal, name, legend_label, axis_id, panel, mark, stack_group, unit from series where workspace_id = ? and item_version_id = ? order by ordinal asc")
    .all(workspaceId, itemVersionId) as { id: Id<"ser">; ordinal: number; name: string; legend_label: string | null; axis_id: string; panel: number; mark: "line" | "bar" | "area" | "scatter" | "band"; stack_group: string | null; unit: string | null }[]
  const series = serRows.map((s) => {
    const obsRows = db.prepare("select x_ord, x_label, x_time, x_num, y_num, y_text, y_low, y_high, status, error_abs, error_basis, text_layer, src_x, src_y from observation where workspace_id = ? and series_id = ? order by x_ord asc")
      .all(workspaceId, s.id) as RawObsRow[]
    return {
      id: s.id, ordinal: s.ordinal, name: s.name, legendLabel: s.legend_label, axisId: s.axis_id, panel: s.panel, mark: s.mark, stackGroup: s.stack_group,
      unit: s.unit ? { symbol: s.unit, scale: 1 as const, kind: "other" as const } : null,
      observations: obsRows.map((o) => mapProjectedObs(`${itemVersionId}.ser${String(s.ordinal)}`, s.axis_id, o)),
    }
  })
  return { chartType: ch.chart_type, panelCount: ch.panel_count, stacking: ch.stacking, xKind: ch.x_kind, extractionMethod: ch.extraction_method, precisionNote: ch.precision_note, axes, series }
}

function resolveBadge(chart: CanonicalChart | null, table: CanonicalTable | null, fallback: ProvenanceBadge | null): ProvenanceBadge {
  if (chart) {
    const statuses = chart.series.flatMap((s) => s.observations.map((o) => o.status))
    if (statuses.length > 0) return computeProvenanceBadge(statuses)
  }
  if (table) {
    const statuses = table.cells.filter((c) => !c.isHeader).map((c) => c.status ?? "labelled")
    if (statuses.length > 0) return computeProvenanceBadge(statuses)
  }
  return fallback ?? "unresolved"
}

function queryItemDataRow(
  writer: SqlWriterLike,
  opts: { readonly workspaceId: Id<"ws">; readonly itemId: Id<"itm">; readonly versionId?: Id<"itv"> },
): RawItemDataRow | undefined {
  return writer.readOnly((db) =>
    (opts.versionId
      ? db.prepare(`${ITEM_DATA_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.id = ? and iv.acl_scope = 'workspace' and d.deleted_at is null`).get(opts.workspaceId, opts.itemId, opts.versionId)
      : db.prepare(`${ITEM_DATA_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and iv.acl_scope = 'workspace' and d.deleted_at is null limit 1`).get(opts.workspaceId, opts.itemId)) as RawItemDataRow | undefined,
  )
}

function buildPayload(opts: {
  readonly row: RawItemDataRow
  readonly canonical: CanonicalItem | null
  readonly chart: CanonicalChart | null
  readonly table: CanonicalTable | null
}): ItemDataPayload {
  const { row, canonical, chart, table } = opts
  const bbox = canonical?.bbox ?? optionalBox(row) ?? { x: 0, y: 0, w: 1, h: 1 }
  const pageUrl = row.page_asset_id ? `/v1/assets/${row.page_asset_id}` : `/v1/documents/${row.document_id}/versions/${row.document_version_id}/pdf#page=${String(row.page_no)}`
  const cropUrl =
    row.status === "live"
      ? `/v1/items/${row.item_id}/crop`
      : `/v1/items/${row.item_id}/export?format=png&view=crop&version=${row.item_version_id}`
  return {
    itemId: row.item_id, itemVersionId: row.item_version_id, documentId: row.document_id, documentVersionId: row.document_version_id,
    kind: row.kind, title: canonical?.title ?? row.title, pageNo: row.page_no, bbox, cropUrl, pageUrl,
    provenanceBadge: resolveBadge(chart, table, row.provenance_badge), extractionStatus: canonical?.extractionStatus ?? row.extraction_status ?? "complete",
    confidence: canonical?.confidence ?? row.confidence ?? null, sourceLine: canonical?.sourceLine ?? null, chart, table,
  }
}

export function createItemDataService(deps: { readonly writer: SqlWriterLike; readonly blobs: BlobStore }): ItemDataService {
  async function load(principal: Principal, itemId: Id<"itm">, options?: { readonly versionId?: Id<"itv"> }) {
    if (!VALID_ID_RE.test(itemId)) return null
    if (options?.versionId && !VALID_ID_RE.test(options.versionId)) return null
    const scope = toWorkspaceScope(principal, "item-data")
    const row = queryItemDataRow(deps.writer, { workspaceId: scope.workspaceId, itemId, versionId: options?.versionId })
    if (!row) return null
    const canonical = await loadCanonicalItemFromArtifact({
      blobs: deps.blobs, scope, blobSha256: row.artifact_blob_sha256, sizeBytes: row.artifact_blob_size,
      mime: row.artifact_blob_mime, itemVersionId: row.item_version_id, itemId: row.item_id,
    })
    const chart = canonical?.chart ?? (row.kind === "chart" ? deps.writer.readOnly((db) => loadProjectedChart(db, scope.workspaceId, row.item_version_id)) : null)
    const table = canonical?.table ?? (row.kind === "table" ? deps.writer.readOnly((db) => loadProjectedTable(db, scope.workspaceId, row.item_version_id)) : null)
    return { payload: buildPayload({ row, canonical, chart, table }), canonical }
  }
  return {
    async getItemData(principal, itemId, options) {
      return (await load(principal, itemId, options))?.payload ?? null
    },
    getCanonicalItem: load,
  }
}
