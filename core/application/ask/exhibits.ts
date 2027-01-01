import type { EvidenceItem, EvidencePack } from "../../domain/answer/binding"
import type { AnswerDraft, ChatAnswerDraft, RequestedExhibit } from "../../domain/answer/draft.schema"
import {
  detectRequestedExhibitTypes,
  type ExhibitCard,
  type ExhibitCoverage,
  type ExhibitKind,
} from "../../domain/answer/exhibits"
import { buildItemCitation } from "../../domain/export/citation"
import type { Hasher, Id } from "../../domain/ids"
import { computeEditionRevision } from "../chat/editions"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { loadCanonicalItemFromArtifact } from "../items/citation"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"

export interface ResolveExhibitsDeps {
  readonly writer: SqlWriterLike
  readonly blobs?: BlobStore
  readonly hasher: Hasher
}

export interface ResolveExhibitsParams {
  readonly workspaceId: Id<"ws">
  readonly scope: WorkspaceScope
  readonly question: string
  readonly draft: AnswerDraft | ChatAnswerDraft
  readonly pack: EvidencePack
  readonly includeSuspect: boolean
  readonly allowedVersionIds?: ReadonlySet<string>
  readonly conversationId?: Id<"cnv">
}

interface RawExhibitRow {
  readonly item_id: Id<"itm">
  readonly item_version_id: Id<"itv">
  readonly document_id: Id<"doc">
  readonly document_version_id: Id<"dv">
  readonly kind: ExhibitKind
  readonly title: string
  readonly caption: string | null
  readonly page_no: number
  readonly bbox_x: number | null
  readonly bbox_y: number | null
  readonly bbox_w: number | null
  readonly bbox_h: number | null
  readonly crop_sha256: string | null
  readonly injection_suspect: number
  readonly document_title: string | null
  readonly locator: string
  readonly publisher_name: string | null
  readonly edition_label: string | null
  readonly published_date: string | null
  readonly period_date: string | null
  readonly artifact_blob_sha256: string | null
  readonly artifact_blob_size: number | null
  readonly artifact_blob_mime: string | null
}

const EXHIBIT_SELECT = `
  select iv.item_id, iv.id as item_version_id, dv.document_id, iv.document_version_id,
         iv.kind, iv.title, iv.caption, iv.page_no, iv.bbox_x, iv.bbox_y, iv.bbox_w, iv.bbox_h,
         iv.crop_sha256, iv.injection_suspect,
         d.title as document_title, d.locator,
         pub.name as publisher_name, edn.label as edition_label, edn.published_date, edn.period_date,
         ea.blob_sha256 as artifact_blob_sha256, ab.size_bytes as artifact_blob_size, ab.mime as artifact_blob_mime
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join edition edn on edn.workspace_id = d.workspace_id and edn.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no
  left join extraction_artifact ea on ea.workspace_id = p.workspace_id and ea.id = p.artifact_id
  left join blob ab on ab.workspace_id = ea.workspace_id and ab.sha256 = ea.blob_sha256
  where iv.workspace_id = ?
    and iv.id = ?
    and iv.document_version_id = ?
    and iv.status = 'live'
    and iv.acl_scope = 'workspace'
    and dv.state = 'published'
    and d.published_version_id = dv.id
    and d.deleted_at is null`

function isChatDraft(draft: AnswerDraft | ChatAnswerDraft): draft is ChatAnswerDraft {
  return "exhibits" in draft || "requestedExhibitTypes" in draft
}

function readPinnedRevision(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly conversationId: Id<"cnv">; readonly documentVersionId: string },
): string | null {
  const row = db
    .prepare(
      `select content_revision from conversation_source
       where workspace_id = ? and conversation_id = ? and document_version_id = ?`,
    )
    .get(params.workspaceId, params.conversationId, params.documentVersionId) as { readonly content_revision: string } | undefined
  return row?.content_revision ?? null
}

function matchesPinnedRevision(
  db: SqlDbLike,
  deps: ResolveExhibitsDeps,
  params: { readonly workspaceId: Id<"ws">; readonly documentVersionId: string; readonly conversationId?: Id<"cnv"> },
): string | null {
  const currentRevision = computeEditionRevision(db, {
    workspaceId: params.workspaceId,
    documentVersionId: params.documentVersionId,
    hasher: deps.hasher,
  })
  if (!currentRevision) return null
  if (!params.conversationId) return currentRevision
  const pinnedRevision = readPinnedRevision(db, {
    workspaceId: params.workspaceId,
    conversationId: params.conversationId,
    documentVersionId: params.documentVersionId,
  })
  return pinnedRevision === currentRevision ? currentRevision : null
}

function queryVerifiedExhibitRow(
  db: SqlDbLike,
  deps: ResolveExhibitsDeps,
  params: {
    readonly workspaceId: Id<"ws">
    readonly req: RequestedExhibit
    readonly includeSuspect: boolean
    readonly allowedVersionIds?: ReadonlySet<string>
    readonly conversationId?: Id<"cnv">
  },
): { readonly row: RawExhibitRow; readonly contentRevision: string } | null {
  const { workspaceId, req, includeSuspect, allowedVersionIds, conversationId } = params
  if (allowedVersionIds && !allowedVersionIds.has(req.documentVersionId)) return null
  const row = db.prepare(EXHIBIT_SELECT).get(workspaceId, req.itemVersionId, req.documentVersionId) as RawExhibitRow | undefined
  if (!row?.crop_sha256) return null
  if ((!includeSuspect && row.injection_suspect === 1) || (req.kind && row.kind !== req.kind)) return null
  const contentRevision = matchesPinnedRevision(db, deps, {
    workspaceId,
    documentVersionId: row.document_version_id,
    conversationId,
  })
  return contentRevision ? { row, contentRevision } : null
}

function toExhibitBox(row: RawExhibitRow): ExhibitCard["bbox"] {
  if (row.bbox_x === null || row.bbox_y === null || row.bbox_w === null || row.bbox_h === null) return null
  return { x: row.bbox_x, y: row.bbox_y, w: row.bbox_w, h: row.bbox_h }
}

function buildExhibitUrls(row: RawExhibitRow) {
  const versionParam = `version=${row.item_version_id}`
  return {
    cropUrl: `/v1/items/${row.item_id}/crop?${versionParam}`,
    copyPngUrl: `/v1/items/${row.item_id}/export?format=png&view=crop&${versionParam}`,
    citationUrl: `/v1/items/${row.item_id}/citation?${versionParam}`,
    sourceUrl: `/v1/items/${row.item_id}/source?${versionParam}`,
    pageUrl: `/v1/documents/${row.document_id}/versions/${row.document_version_id}/pages/${String(row.page_no)}`,
    pdfUrl: `/v1/documents/${row.document_id}/versions/${row.document_version_id}/pdf#page=${String(row.page_no)}`,
  }
}

async function projectExhibitCard(
  deps: ResolveExhibitsDeps,
  scope: WorkspaceScope,
  matched: { readonly row: RawExhibitRow; readonly contentRevision: string },
): Promise<ExhibitCard> {
  const { row, contentRevision } = matched
  const canonical = deps.blobs
    ? await loadCanonicalItemFromArtifact({
        blobs: deps.blobs, scope, blobSha256: row.artifact_blob_sha256, sizeBytes: row.artifact_blob_size,
        mime: row.artifact_blob_mime, itemVersionId: row.item_version_id, itemId: row.item_id,
      })
    : null
  const citation = buildItemCitation({
    documentTitle: row.document_title ?? row.locator, publisher: row.publisher_name,
    editionDate: row.published_date ?? row.period_date, pageNo: row.page_no, itemTitle: row.title,
    itemId: row.item_id, itemVersionId: row.item_version_id, itemUrl: `/v1/items/${row.item_id}`,
    sourceLine: canonical?.sourceLine ?? null,
  })
  return {
    itemId: row.item_id, itemVersionId: row.item_version_id, documentId: row.document_id,
    documentVersionId: row.document_version_id, kind: row.kind, title: row.title, caption: row.caption,
    documentTitle: row.document_title ?? "Untitled report", publisher: row.publisher_name,
    editionLabel: row.edition_label, editionPeriod: row.period_date ?? row.published_date,
    pageNo: row.page_no, bbox: toExhibitBox(row), contentRevision, cropSha256: row.crop_sha256,
    ...buildExhibitUrls(row), citationText: citation.text,
    actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
  }
}

function buildPackItemLookup(items: readonly EvidenceItem[], includeSuspect: boolean): ReadonlyMap<string, EvidenceItem> {
  const byKey = new Map<string, EvidenceItem>()
  for (const item of items) {
    if (!item.entitled || item.sourceDeleted) continue
    if (!includeSuspect && item.suspect) continue
    byKey.set(`${item.documentVersionId}|${item.itemVersionId}`, item)
  }
  return byKey
}

function isRequestAllowedByPack(
  packLookup: ReadonlyMap<string, EvidenceItem>,
  req: RequestedExhibit,
): boolean {
  const packItem = packLookup.get(`${req.documentVersionId}|${req.itemVersionId}`)
  return Boolean(packItem && (!req.kind || !packItem.kind || packItem.kind === req.kind))
}

function collectVerifiedExhibitRows(
  deps: ResolveExhibitsDeps,
  params: ResolveExhibitsParams,
  requestedList: readonly RequestedExhibit[],
): { readonly matchedRows: readonly { readonly row: RawExhibitRow; readonly contentRevision: string }[]; readonly droppedCount: number } {
  const packLookup = buildPackItemLookup(params.pack.items, params.includeSuspect)
  const seen = new Set<string>()
  const matchedRows: { readonly row: RawExhibitRow; readonly contentRevision: string }[] = []
  let droppedCount = 0
  for (const req of requestedList) {
    if (!isRequestAllowedByPack(packLookup, req)) {
      droppedCount += 1
      continue
    }
    if (seen.has(req.itemVersionId)) continue
    const verified = deps.writer.readOnly((db) =>
      queryVerifiedExhibitRow(db, deps, {
        workspaceId: params.workspaceId, req, includeSuspect: params.includeSuspect,
        allowedVersionIds: params.allowedVersionIds, conversationId: params.conversationId,
      }),
    )
    if (!verified) {
      droppedCount += 1
      continue
    }
    seen.add(req.itemVersionId)
    matchedRows.push(verified)
  }
  return { matchedRows, droppedCount }
}

export async function resolveVerifiedExhibits(
  deps: ResolveExhibitsDeps,
  params: ResolveExhibitsParams,
): Promise<{ readonly exhibits: readonly ExhibitCard[]; readonly exhibitCoverage?: ExhibitCoverage }> {
  const requestedList = isChatDraft(params.draft) ? (params.draft.exhibits ?? []) : []
  const draftTypes = isChatDraft(params.draft) ? params.draft.requestedExhibitTypes : undefined
  const requestedTypes = detectRequestedExhibitTypes(params.question, draftTypes)
  const { matchedRows, droppedCount } = collectVerifiedExhibitRows(deps, params, requestedList)
  const exhibits: ExhibitCard[] = []
  for (const matched of matchedRows) {
    exhibits.push(await projectExhibitCard(deps, params.scope, matched))
  }
  if (requestedTypes.length === 0 && exhibits.length === 0 && droppedCount === 0) return { exhibits }
  const foundTypesSet = new Set<ExhibitKind>(exhibits.map((e) => e.kind))
  const foundTypes: ExhibitKind[] = (["chart", "table"] as const).filter((k) => foundTypesSet.has(k))
  return {
    exhibits,
    exhibitCoverage: {
      requestedTypes,
      foundTypes,
      missingTypes: requestedTypes.filter((k) => !foundTypesSet.has(k)),
      droppedCount,
    },
  }
}
