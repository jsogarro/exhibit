import type { CanonicalBox, CanonicalItem } from "../../domain/canonical/page.schema"
import type { Id } from "../../domain/ids"
import type { SqlWriterLike } from "../deletion/types"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import { loadCanonicalItemFromArtifact } from "./citation"

export function dashboardTileSourceUrl(itemId: Id<"itm">, versionId: Id<"itv">): string {
  return `/v1/items/${itemId}/source?version=${versionId}`
}

export type SourceFieldKind =
  | "title" | "caption" | "axis_label" | "unit" | "source_line" | "publisher" | "edition_date"

export interface ItemSourceTarget {
  readonly kind: "item" | "field" | "observation" | "cell"
  readonly id?: string
  readonly field?: SourceFieldKind
  readonly pageNo: number
  readonly bbox: CanonicalBox | null
  readonly value: string | null
}

export interface ItemSourceView {
  readonly itemId: Id<"itm">; readonly itemVersionId: Id<"itv">; readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv">
  readonly documentTitle: string; readonly locator: string; readonly pageNo: number; readonly bbox: CanonicalBox | null
  readonly pageWidthPt: number | null; readonly pageHeightPt: number | null; readonly pageAssetId: Id<"ast"> | null
  readonly pageUrl: string | null; readonly cropUrl: string; readonly pdfUrl: string; readonly target?: ItemSourceTarget
}

export interface ItemSourceQueryOptions {
  readonly versionId?: Id<"itv">; readonly field?: SourceFieldKind; readonly axisId?: string
  readonly observationId?: string; readonly cellId?: string
}

export interface ItemSourceService {
  getItemSource(principal: Principal, itemId: Id<"itm">, options?: ItemSourceQueryOptions): Promise<ItemSourceView | null>
}

interface RawItemSourceRow {
  readonly item_id: Id<"itm">; readonly item_version_id: Id<"itv">; readonly document_id: Id<"doc">; readonly document_version_id: Id<"dv">
  readonly status: "staged" | "live" | "superseded"
  readonly document_title: string | null; readonly locator: string; readonly page_no: number; readonly title: string; readonly caption: string | null
  readonly bbox_x: number | null; readonly bbox_y: number | null; readonly bbox_w: number | null; readonly bbox_h: number | null
  readonly width_pt: number | null; readonly height_pt: number | null; readonly page_asset_id: Id<"ast"> | null
  readonly publisher_name: string | null; readonly published_date: string | null; readonly period_date: string | null
  readonly artifact_blob_sha256: string | null; readonly artifact_blob_size: number | null; readonly artifact_blob_mime: string | null
}

const SOURCE_SELECT = `
  select iv.item_id, iv.id as item_version_id, dv.document_id, iv.document_version_id, iv.status,
         d.title as document_title, d.locator, iv.page_no, iv.title, iv.caption,
         iv.bbox_x, iv.bbox_y, iv.bbox_w, iv.bbox_h, p.width_pt, p.height_pt,
         (select a.id from asset a where a.workspace_id = iv.workspace_id and a.document_version_id = iv.document_version_id and a.kind = 'page' and a.page_no = iv.page_no limit 1) as page_asset_id,
         pub.name as publisher_name, edn.published_date, edn.period_date,
         ea.blob_sha256 as artifact_blob_sha256, ab.size_bytes as artifact_blob_size, ab.mime as artifact_blob_mime
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join edition edn on edn.workspace_id = d.workspace_id and edn.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no
  left join extraction_artifact ea on ea.workspace_id = p.workspace_id and ea.id = p.artifact_id
  left join blob ab on ab.workspace_id = ea.workspace_id and ab.sha256 = ea.blob_sha256`

function unionBoxes(boxes: readonly CanonicalBox[]): CanonicalBox | null {
  if (boxes.length === 0) return null
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity
  for (const b of boxes) {
    minX = Math.min(minX, b.x); minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h)
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

function rowBox(row: RawItemSourceRow): CanonicalBox | null {
  return row.bbox_x === null || row.bbox_y === null || row.bbox_w === null || row.bbox_h === null
    ? null
    : { x: row.bbox_x, y: row.bbox_y, w: row.bbox_w, h: row.bbox_h }
}

interface ResolveTargetInput {
  readonly row: RawItemSourceRow
  readonly canonical: CanonicalItem | null
  readonly itemBox: CanonicalBox | null
  readonly options: ItemSourceQueryOptions
}

function resolveAxisBoxAndValue(input: ResolveTargetInput, field: "axis_label" | "unit"): { readonly bbox: CanonicalBox | null; readonly value: string | null } {
  const axes = input.canonical?.chart?.axes ?? []
  const picked =
    (input.options.axisId ? axes.find((a) => a.id === input.options.axisId) : undefined) ??
    axes.find((a) => (field === "unit" ? a.unit !== null : a.label.trim().length > 0)) ??
    axes.at(0)
  if (picked) {
    const tickBox = unionBoxes(picked.ticks.map((t) => t.bbox))
    return { bbox: tickBox ?? input.itemBox, value: field === "axis_label" ? picked.label : (picked.unit?.symbol ?? null) }
  }
  const tableUnit = field === "unit" ? (input.canonical?.table?.unitNote ?? null) : null
  return { bbox: input.itemBox, value: tableUnit }
}

function resolveFieldTarget(input: ResolveTargetInput, field: SourceFieldKind): ItemSourceTarget {
  const { row, canonical, itemBox } = input
  if (field === "publisher") return { kind: "field", field, pageNo: 1, bbox: null, value: row.publisher_name }
  if (field === "edition_date") return { kind: "field", field, pageNo: 1, bbox: null, value: row.published_date ?? row.period_date }
  if (field === "title") return { kind: "field", field, pageNo: row.page_no, bbox: itemBox, value: canonical?.title ?? row.title }
  if (field === "caption") return { kind: "field", field, pageNo: row.page_no, bbox: itemBox, value: canonical?.caption ?? row.caption }
  if (field === "source_line") return { kind: "field", field, pageNo: row.page_no, bbox: itemBox, value: canonical?.sourceLine ?? null }
  const axisRes = resolveAxisBoxAndValue(input, field)
  return { kind: "field", field, pageNo: row.page_no, bbox: axisRes.bbox, value: axisRes.value }
}

function findObservationTarget(input: ResolveTargetInput, obsId: string): ItemSourceTarget | null {
  for (const s of input.canonical?.chart?.series ?? []) {
    const obs = s.observations.find((o) => o.id === obsId)
    if (obs) {
      const value = obs.y === null ? (obs.yText ?? null) : String(obs.y)
      return { kind: "observation", id: obs.id, pageNo: input.row.page_no, bbox: obs.bbox ?? input.itemBox, value }
    }
  }
  return null
}

function resolveSubTarget(input: ResolveTargetInput): ItemSourceTarget | null {
  const { row, canonical, itemBox, options } = input
  if (options.observationId) return findObservationTarget(input, options.observationId)
  if (options.cellId) {
    const cell = canonical?.table?.cells.find((c) => c.id === options.cellId)
    return cell ? { kind: "cell", id: cell.id, pageNo: row.page_no, bbox: cell.bbox ?? itemBox, value: cell.text } : null
  }
  return options.field ? resolveFieldTarget(input, options.field) : null
}

function mapSourceRow(row: RawItemSourceRow, target?: ItemSourceTarget): ItemSourceView {
  const cropUrl =
    row.status === "live"
      ? `/v1/items/${row.item_id}/crop`
      : `/v1/items/${row.item_id}/export?format=png&view=crop&version=${row.item_version_id}`
  const base: ItemSourceView = {
    itemId: row.item_id, itemVersionId: row.item_version_id, documentId: row.document_id, documentVersionId: row.document_version_id,
    documentTitle: row.document_title ?? row.locator, locator: row.locator, pageNo: row.page_no, bbox: rowBox(row),
    pageWidthPt: row.width_pt, pageHeightPt: row.height_pt, pageAssetId: row.page_asset_id,
    pageUrl: row.page_asset_id ? `/v1/assets/${row.page_asset_id}` : null,
    cropUrl, pdfUrl: `/v1/documents/${row.document_id}/versions/${row.document_version_id}/pdf`,
  }
  return target ? { ...base, target } : base
}

function querySourceRow(
  writer: SqlWriterLike,
  opts: { readonly workspaceId: Id<"ws">; readonly itemId: Id<"itm">; readonly versionId?: Id<"itv"> },
): RawItemSourceRow | undefined {
  return writer.readOnly((db) =>
    (opts.versionId
      ? db.prepare(`${SOURCE_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.id = ? and iv.acl_scope = 'workspace' and d.deleted_at is null`).get(opts.workspaceId, opts.itemId, opts.versionId)
      : db.prepare(`${SOURCE_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and iv.acl_scope = 'workspace' and d.deleted_at is null limit 1`).get(opts.workspaceId, opts.itemId)) as RawItemSourceRow | undefined,
  )
}

export function createItemSourceService(writer: SqlWriterLike, blobs?: BlobStore): ItemSourceService {
  return {
    async getItemSource(principal, itemId, options) {
      const scope = toWorkspaceScope(principal, "item-source")
      const row = querySourceRow(writer, { workspaceId: scope.workspaceId, itemId, versionId: options?.versionId })
      if (!row) return null
      const hasSubTarget = Boolean(options?.field ?? options?.observationId ?? options?.cellId)
      if (!hasSubTarget || !options) return mapSourceRow(row)

      const canonical = blobs
        ? await loadCanonicalItemFromArtifact({
            blobs, scope, blobSha256: row.artifact_blob_sha256, sizeBytes: row.artifact_blob_size,
            mime: row.artifact_blob_mime, itemVersionId: row.item_version_id, itemId: row.item_id,
          })
        : null
      const target = resolveSubTarget({ row, canonical, itemBox: canonical?.bbox ?? rowBox(row), options })
      return target ? mapSourceRow(row, target) : null
    },
  }
}
