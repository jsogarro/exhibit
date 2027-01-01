import type { ReleasedSpanHighlight } from "../../domain/answer/release"
import type { Id } from "../../domain/ids"
import { mapNormalizedRangeToOriginal, normalizePageTextWithMap } from "../../domain/search/page-text-norm"
import { resolveSingleSpanHighlight } from "../ask/span-geometry"
import { readStreamToBuffer, VALID_ID_RE } from "../assets/helpers"
import type { SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { PdfProcessor } from "../ports/pdf"

export interface DocumentVersionPageQuery {
  readonly documentId: string
  readonly versionId: string
  readonly pageNo: number
  readonly spanId?: string
  readonly normStart?: number
  readonly normEnd?: number
  readonly textSha256?: string
}

export interface DocumentVersionPageView {
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly documentTitle: string
  readonly publisher: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly pageCount: number | null
  readonly widthPt: number | null
  readonly heightPt: number | null
  readonly rotation: number
  readonly pageStatus: string
  readonly hasText: boolean
  readonly textSha256: string | null
  readonly pageAssetId: Id<"ast"> | null
  readonly pageImageUrl: string | null
  readonly pdfUrl: string
  readonly snippet: string | null
  readonly highlight: ReleasedSpanHighlight | null
}

export interface PageSourceService {
  readonly getDocumentVersionPage: (
    principal: Principal,
    query: DocumentVersionPageQuery,
  ) => Promise<DocumentVersionPageView | null>
}

interface RawPageSourceRow {
  readonly document_id: Id<"doc">
  readonly document_version_id: Id<"dv">
  readonly document_title: string | null
  readonly publisher_name: string | null
  readonly edition_label: string | null
  readonly period_date: string | null
  readonly published_date: string | null
  readonly page_no: number
  readonly page_count: number | null
  readonly width_pt: number | null
  readonly height_pt: number | null
  readonly rotation: number
  readonly status: string
  readonly has_text: number
  readonly text_sha256: string | null
  readonly text_size_bytes: number | null
  readonly text_mime: string | null
  readonly page_asset_id: Id<"ast"> | null
}

const PAGE_SOURCE_SELECT = `
  select dv.document_id, dv.id as document_version_id,
         d.title as document_title, pub.name as publisher_name,
         edn.label as edition_label, edn.period_date, edn.published_date,
         p.page_no, dv.page_count, p.width_pt, p.height_pt, p.rotation,
         p.status, p.has_text, p.text_sha256,
         tb.size_bytes as text_size_bytes, tb.mime as text_mime,
         (select a.id from asset a
          where a.workspace_id = p.workspace_id and a.document_version_id = p.document_version_id
            and a.kind = 'page' and a.page_no = p.page_no limit 1) as page_asset_id
  from page p
  join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join edition edn on edn.workspace_id = d.workspace_id and edn.id = d.edition_id
  left join blob tb on tb.workspace_id = p.workspace_id and tb.sha256 = p.text_sha256
  where p.workspace_id = ?
    and dv.document_id = ?
    and dv.id = ?
    and p.page_no = ?
    and dv.state in ('published', 'superseded')
    and d.deleted_at is null
    and not exists (
      select 1 from item_version iv
      where iv.workspace_id = p.workspace_id
        and iv.document_version_id = p.document_version_id
        and iv.page_no = p.page_no
        and iv.status in ('live', 'superseded')
        and iv.acl_scope <> 'workspace'
    )`

export interface CreatePageSourceDeps {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly pdf?: Pick<PdfProcessor, "extractPageWordBoxes" | "extractPageWordLayout">
}

async function readPageTextForSnippet(
  deps: CreatePageSourceDeps,
  params: { readonly scope: WorkspaceScope; readonly row: RawPageSourceRow; readonly expectedSha: string },
): Promise<string | null> {
  const { scope, row, expectedSha } = params
  if (!row.text_sha256 || row.text_sha256 !== expectedSha || row.text_size_bytes === null || !row.text_mime) return null
  if (!(await deps.blobs.exists(scope, row.text_sha256))) return null
  const stream = await deps.blobs.get(scope, {
    workspaceId: scope.workspaceId, sha256: row.text_sha256, sizeBytes: row.text_size_bytes, mime: row.text_mime,
  })
  return (await readStreamToBuffer(stream)).toString("utf8")
}

async function resolveSnippetAndHighlight(
  deps: CreatePageSourceDeps,
  params: { readonly scope: WorkspaceScope; readonly row: RawPageSourceRow; readonly query: DocumentVersionPageQuery },
): Promise<{ readonly snippet: string | null; readonly highlight: ReleasedSpanHighlight | null }> {
  const { scope, row, query } = params
  if (query.normStart === undefined || query.normEnd === undefined || !query.textSha256) {
    return { snippet: null, highlight: null }
  }
  const rawText = await readPageTextForSnippet(deps, { scope, row, expectedSha: query.textSha256 })
  if (rawText === null) return { snippet: null, highlight: null }
  const norm = normalizePageTextWithMap(rawText)
  if (query.normStart < 0 || query.normEnd <= query.normStart || query.normEnd > norm.normalizedText.length) {
    return { snippet: null, highlight: null }
  }
  const snippet = norm.normalizedText.slice(query.normStart, query.normEnd)
  const orig = mapNormalizedRangeToOriginal(norm.segments, { normStart: query.normStart, normEnd: query.normEnd })
  const highlight = await resolveSingleSpanHighlight(
    { writer: deps.writer, blobs: deps.blobs, pdf: deps.pdf },
    {
      workspaceId: scope.workspaceId,
      scope,
      span: {
        spanId: query.spanId ?? `page:${row.document_version_id}:${String(row.page_no)}`,
        documentId: row.document_id, documentVersionId: row.document_version_id,
        documentTitle: row.document_title ?? "Untitled report",
        editionPeriod: row.period_date ?? row.published_date, pageNo: row.page_no,
        textSha256: query.textSha256, normStart: query.normStart, normEnd: query.normEnd,
        origStart: orig?.origStart ?? null, origEnd: orig?.origEnd ?? null,
        spanText: norm.normalizedText, localNormStart: query.normStart, localNormEnd: query.normEnd, quote: snippet,
      },
    },
  )
  return { snippet, highlight }
}

export function createPageSourceService(deps: CreatePageSourceDeps): PageSourceService {
  return {
    async getDocumentVersionPage(principal, query) {
      if (!VALID_ID_RE.test(query.documentId) || !VALID_ID_RE.test(query.versionId)) return null
      if (!Number.isInteger(query.pageNo) || query.pageNo < 1) return null
      const scope = toWorkspaceScope(principal, "get-document-version-page")
      const row = deps.writer.readOnly((db) =>
        db.prepare(PAGE_SOURCE_SELECT).get(scope.workspaceId, query.documentId, query.versionId, query.pageNo) as
          | RawPageSourceRow
          | undefined,
      )
      if (!row) return null
      const { snippet, highlight } = await resolveSnippetAndHighlight(deps, { scope, row, query })
      return {
        documentId: row.document_id,
        documentVersionId: row.document_version_id,
        documentTitle: row.document_title ?? "Untitled report",
        publisher: row.publisher_name,
        editionLabel: row.edition_label,
        editionPeriod: row.period_date ?? row.published_date,
        pageNo: row.page_no,
        pageCount: row.page_count,
        widthPt: row.width_pt,
        heightPt: row.height_pt,
        rotation: row.rotation,
        pageStatus: row.status,
        hasText: row.has_text === 1,
        textSha256: row.text_sha256,
        pageAssetId: row.page_asset_id,
        pageImageUrl: row.page_asset_id ? `/v1/assets/${row.page_asset_id}` : null,
        pdfUrl: `/v1/documents/${row.document_id}/versions/${row.document_version_id}/pdf#page=${String(row.page_no)}`,
        snippet,
        highlight,
      }
    },
  }
}
