import {
  CanonicalPageSchema,
  type CanonicalItem,
} from "../../domain/canonical/page.schema"
import { buildItemCitation, type ItemCitation } from "../../domain/export/citation"
import type { Id } from "../../domain/ids"
import { readStreamToBuffer, VALID_ID_RE } from "../assets/helpers"
import type { SqlWriterLike } from "../deletion/types"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"

export interface ItemCitationService {
  getItemCitation(
    principal: Principal,
    itemId: Id<"itm">,
    options?: { readonly versionId?: Id<"itv"> },
  ): Promise<ItemCitation | null>
}

interface RawCitationRow {
  readonly item_id: Id<"itm">
  readonly item_version_id: Id<"itv">
  readonly page_no: number
  readonly item_title: string
  readonly document_title: string | null
  readonly locator: string
  readonly publisher_name: string | null
  readonly published_date: string | null
  readonly period_date: string | null
  readonly artifact_blob_sha256: string | null
  readonly artifact_blob_size: number | null
  readonly artifact_blob_mime: string | null
}

const CITATION_SELECT = `
  select iv.item_id, iv.id as item_version_id, iv.page_no, iv.title as item_title,
         d.title as document_title, d.locator,
         pub.name as publisher_name,
         edn.published_date, edn.period_date,
         ea.blob_sha256 as artifact_blob_sha256,
         ab.size_bytes as artifact_blob_size,
         ab.mime as artifact_blob_mime
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join edition edn on edn.workspace_id = d.workspace_id and edn.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no
  left join extraction_artifact ea on ea.workspace_id = p.workspace_id and ea.id = p.artifact_id
  left join blob ab on ab.workspace_id = ea.workspace_id and ab.sha256 = ea.blob_sha256`

export async function loadCanonicalItemFromArtifact(params: {
  readonly blobs: BlobStore
  readonly scope: WorkspaceScope
  readonly blobSha256: string | null
  readonly sizeBytes: number | null
  readonly mime: string | null
  readonly itemVersionId: Id<"itv">
  readonly itemId: Id<"itm">
}): Promise<CanonicalItem | null> {
  const { blobs, scope, blobSha256, sizeBytes, mime, itemVersionId, itemId } = params
  if (!blobSha256 || sizeBytes === null || !mime) return null
  const present = await blobs.exists(scope, blobSha256)
  if (!present) return null
  const stream = await blobs.get(scope, {
    workspaceId: scope.workspaceId,
    sha256: blobSha256,
    sizeBytes,
    mime,
  })
  const buf = await readStreamToBuffer(stream)
  const parsed = CanonicalPageSchema.safeParse(JSON.parse(buf.toString("utf8")))
  if (!parsed.success) return null
  return (
    parsed.data.items.find((it) => it.itemVersionId === itemVersionId) ??
    parsed.data.items.find((it) => it.itemId === itemId) ??
    null
  )
}

export function createItemCitationService(deps: {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
}): ItemCitationService {
  return {
    async getItemCitation(principal, itemId, options) {
      if (!VALID_ID_RE.test(itemId)) return null
      if (options?.versionId && !VALID_ID_RE.test(options.versionId)) return null
      const scope = toWorkspaceScope(principal, "item-citation")
      const row = deps.writer.readOnly((db) =>
        (options?.versionId
          ? db
              .prepare(
                `${CITATION_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.id = ? and iv.acl_scope = 'workspace' and d.deleted_at is null`,
              )
              .get(scope.workspaceId, itemId, options.versionId)
          : db
              .prepare(
                `${CITATION_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and iv.acl_scope = 'workspace' and d.deleted_at is null limit 1`,
              )
              .get(scope.workspaceId, itemId)) as RawCitationRow | undefined,
      )
      if (!row) return null

      const canonical = await loadCanonicalItemFromArtifact({
        blobs: deps.blobs,
        scope,
        blobSha256: row.artifact_blob_sha256,
        sizeBytes: row.artifact_blob_size,
        mime: row.artifact_blob_mime,
        itemVersionId: row.item_version_id,
        itemId: row.item_id,
      })

      return buildItemCitation({
        documentTitle: row.document_title ?? row.locator,
        publisher: row.publisher_name,
        editionDate: row.published_date ?? row.period_date,
        pageNo: row.page_no,
        itemTitle: row.item_title,
        itemId: row.item_id,
        itemVersionId: row.item_version_id,
        itemUrl: `/v1/items/${row.item_id}`,
        sourceLine: canonical?.sourceLine ?? null,
      })
    },
  }
}
