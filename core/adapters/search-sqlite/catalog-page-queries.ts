import type { IndexablePageRow } from "../../application/index/types"
import type { Id } from "../../domain/ids"
import type { CatalogWriter } from "../catalog-sqlite/writer"

interface RawIndexablePage {
  readonly workspace_id: Id<"ws">
  readonly document_id: Id<"doc">
  readonly document_version_id: Id<"dv">
  readonly page_no: number
  readonly status: string
  readonly has_text: number
  readonly text_sha256: string | null
  readonly failure_reason: string | null
}

function mapIndexablePage(r: RawIndexablePage): IndexablePageRow {
  return {
    workspaceId: r.workspace_id,
    documentId: r.document_id,
    documentVersionId: r.document_version_id,
    pageNo: r.page_no,
    status: r.status,
    hasText: r.has_text === 1,
    textSha256: r.text_sha256,
    failureReason: r.failure_reason,
  }
}

export function listVersionPagesFromCatalog(
  writer: CatalogWriter,
  workspaceId: Id<"ws">,
  documentVersionId: Id<"dv">,
): Promise<readonly IndexablePageRow[]> {
  return Promise.resolve(
    writer.readOnly((db) =>
      (
        db
          .prepare(
            `select p.workspace_id, dv.document_id, p.document_version_id, p.page_no,
                    p.status, p.has_text, p.text_sha256, p.failure_reason
             from page p
             join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
             join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
             where p.workspace_id = ? and p.document_version_id = ? and d.deleted_at is null
             order by p.page_no asc`,
          )
          .all(workspaceId, documentVersionId) as RawIndexablePage[]
      ).map(mapIndexablePage),
    ),
  )
}

export function listLivePagesFromCatalog(
  writer: CatalogWriter,
  workspaceId: Id<"ws">,
): Promise<readonly IndexablePageRow[]> {
  return Promise.resolve(
    writer.readOnly((db) =>
      (
        db
          .prepare(
            `select p.workspace_id, dv.document_id, p.document_version_id, p.page_no,
                    p.status, p.has_text, p.text_sha256, p.failure_reason
             from document d
             join document_version dv on dv.workspace_id = d.workspace_id and dv.id = d.published_version_id
             join page p on p.workspace_id = dv.workspace_id and p.document_version_id = dv.id
             where d.workspace_id = ? and d.deleted_at is null and dv.state = 'published'
             order by dv.id asc, p.page_no asc`,
          )
          .all(workspaceId) as RawIndexablePage[]
      ).map(mapIndexablePage),
    ),
  )
}
