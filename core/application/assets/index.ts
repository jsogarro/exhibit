import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { SqlWriterLike } from "../deletion/types"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { LeaseStore } from "../ports/lease"
import {
  buildAssetHeaders,
  extensionForMime,
  parseByteRangeHeader,
  PDF_MIME,
  sanitizeDispositionFilename,
  snapAssetWidth,
  type StreamedAssetResult,
  VALID_ID_RE,
} from "./helpers"
import { buildVariantsForVersion, type RawCropRow, serveResizedItemCrop } from "./variants"

export {
  type ByteRange,
  parseByteRangeHeader,
  sanitizeDispositionFilename,
  snapAssetWidth,
  type StreamedAssetResult,
} from "./helpers"

export interface AssetsService {
  getAsset(
    principal: Principal,
    assetId: string,
    options?: { readonly rangeHeader?: string | null },
  ): Promise<StreamedAssetResult | null>
  getItemCrop(
    principal: Principal,
    itemId: string,
    options?: { readonly width?: number; readonly download?: boolean; readonly versionId?: string },
  ): Promise<StreamedAssetResult | null>
  getVersionPdf(
    principal: Principal,
    documentId: string,
    versionId: string,
    options?: { readonly rangeHeader?: string | null },
  ): Promise<StreamedAssetResult | null>
  buildAssetVariants(
    scope: WorkspaceScope,
    documentVersionId: Id<"dv">,
    leaseOwner: string,
  ): Promise<{ readonly variantsWritten: number }>
}

export interface CreateAssetsServiceDeps {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly assetWidths: readonly number[]
  readonly leaseTtlMs: number
}

interface RawAssetRow {
  readonly id: Id<"ast">
  readonly document_version_id: Id<"dv"> | null
  readonly kind: string
  readonly sha256: string
  readonly mime: string
  readonly width: number | null
  readonly height: number | null
  readonly dpi: number | null
  readonly size_bytes: number
  readonly doc_title: string | null
  readonly doc_deleted_at: string | null
}

async function resolveAssetStream(params: {
  readonly deps: CreateAssetsServiceDeps
  readonly scope: WorkspaceScope
  readonly assetId: string
  readonly rangeHeader?: string | null
}): Promise<StreamedAssetResult | null> {
  const { deps, scope, assetId, rangeHeader } = params
  if (!VALID_ID_RE.test(assetId)) return null
  const row = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select a.id, a.document_version_id, a.kind, a.sha256, a.mime, a.width, a.height, a.dpi,
                b.size_bytes, d.title as doc_title, d.deleted_at as doc_deleted_at
         from asset a
         join blob b on b.workspace_id = a.workspace_id and b.sha256 = a.sha256
         left join document_version dv on dv.workspace_id = a.workspace_id and dv.id = a.document_version_id
         left join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where a.workspace_id = ? and a.id = ?
           and (
             a.document_version_id is null
             or not exists (
               select 1 from item_version iv
               where iv.workspace_id = a.workspace_id
                 and iv.document_version_id = a.document_version_id
                 and (a.page_no is null or iv.page_no = a.page_no)
                 and iv.status in ('live', 'superseded')
                 and iv.acl_scope <> 'workspace'
             )
           )`,
      )
      .get(scope.workspaceId, assetId) as RawAssetRow | undefined,
  )
  if (!row || (row.document_version_id !== null && row.doc_deleted_at !== null)) return null

  const range = row.mime === PDF_MIME ? parseByteRangeHeader(rangeHeader, row.size_bytes) : null
  const stream = await deps.blobs.get(
    scope,
    { workspaceId: scope.workspaceId, sha256: row.sha256, sizeBytes: row.size_bytes, mime: row.mime },
    range ? { range } : undefined,
  )
  const headers = buildAssetHeaders({
    mime: row.mime,
    sha256: row.sha256,
    filename: `${sanitizeDispositionFilename(row.doc_title, row.id)}.${extensionForMime(row.mime)}`,
    width: row.width,
    height: row.height,
    dpi: row.dpi,
    totalBytes: row.size_bytes,
    range,
  })
  return { status: range ? 206 : 200, body: stream, headers }
}

const ITEM_CROP_SELECT = `
  select iv.id as item_version_id, iv.document_version_id, iv.page_no, iv.title,
         iv.crop_sha256, b.size_bytes, b.mime
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  join blob b on b.workspace_id = iv.workspace_id and b.sha256 = iv.crop_sha256`

async function resolveItemCropStream(params: {
  readonly deps: CreateAssetsServiceDeps
  readonly scope: WorkspaceScope
  readonly itemId: string
  readonly options?: { readonly width?: number; readonly download?: boolean; readonly versionId?: string }
}): Promise<StreamedAssetResult | null> {
  const { deps, scope, itemId, options } = params
  if (!VALID_ID_RE.test(itemId)) return null
  if (options?.versionId !== undefined && !VALID_ID_RE.test(options.versionId)) return null
  const row = deps.writer.readOnly((db) =>
    (options?.versionId
      ? db
          .prepare(`${ITEM_CROP_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.id = ? and iv.status in ('live', 'superseded') and iv.acl_scope = 'workspace' and d.deleted_at is null limit 1`)
          .get(scope.workspaceId, itemId, options.versionId)
      : db
          .prepare(`${ITEM_CROP_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and iv.acl_scope = 'workspace' and d.deleted_at is null limit 1`)
          .get(scope.workspaceId, itemId)) as RawCropRow | undefined,
  )
  if (!row) return null

  const requestedWidth =
    options?.width !== undefined && Number.isFinite(options.width) && options.width > 0
      ? snapAssetWidth(options.width, deps.assetWidths)
      : null
  if (requestedWidth !== null) {
    return serveResizedItemCrop({ deps, scope, itemId, row, requestedWidth, download: options?.download })
  }

  const stream = await deps.blobs.get(scope, {
    workspaceId: scope.workspaceId,
    sha256: row.crop_sha256,
    sizeBytes: row.size_bytes,
    mime: row.mime,
  })
  return {
    status: 200,
    body: stream,
    headers: buildAssetHeaders({
      mime: row.mime,
      sha256: row.crop_sha256,
      filename: `${sanitizeDispositionFilename(row.title, itemId)}.png`,
      download: options?.download,
      totalBytes: row.size_bytes,
    }),
  }
}

async function resolveVersionPdfStream(params: {
  readonly deps: CreateAssetsServiceDeps
  readonly scope: WorkspaceScope
  readonly documentId: string
  readonly versionId: string
  readonly rangeHeader?: string | null
}): Promise<StreamedAssetResult | null> {
  const { deps, scope, documentId, versionId, rangeHeader } = params
  if (!VALID_ID_RE.test(documentId) || !VALID_ID_RE.test(versionId)) return null
  const row = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select dv.pdf_sha256, b.size_bytes, d.title, d.locator
         from document_version dv
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         join blob b on b.workspace_id = dv.workspace_id and b.sha256 = dv.pdf_sha256
         where dv.workspace_id = ? and dv.document_id = ? and dv.id = ? and d.deleted_at is null
           and not exists (
             select 1 from item_version iv
             where iv.workspace_id = dv.workspace_id and iv.document_version_id = dv.id
               and iv.status in ('live', 'superseded') and iv.acl_scope <> 'workspace'
           )`,
      )
      .get(scope.workspaceId, documentId, versionId) as
      | { readonly pdf_sha256: string; readonly size_bytes: number; readonly title: string | null; readonly locator: string }
      | undefined,
  )
  if (!row) return null

  const range = parseByteRangeHeader(rangeHeader, row.size_bytes)
  const stream = await deps.blobs.get(
    scope,
    { workspaceId: scope.workspaceId, sha256: row.pdf_sha256, sizeBytes: row.size_bytes, mime: PDF_MIME },
    range ? { range } : undefined,
  )
  const name = sanitizeDispositionFilename(row.title ?? row.locator, versionId)
  const headers = buildAssetHeaders({
    mime: PDF_MIME,
    sha256: row.pdf_sha256,
    filename: name.endsWith(".pdf") ? name : `${name}.pdf`,
    totalBytes: row.size_bytes,
    range,
  })
  return { status: range ? 206 : 200, body: stream, headers }
}

export function createAssetsService(deps: CreateAssetsServiceDeps): AssetsService {
  return {
    getAsset: (principal, assetId, options) =>
      resolveAssetStream({ deps, scope: toWorkspaceScope(principal, "get-asset"), assetId, rangeHeader: options?.rangeHeader }),
    getItemCrop: (principal, itemId, options) =>
      resolveItemCropStream({ deps, scope: toWorkspaceScope(principal, "get-crop"), itemId, options }).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "blob_not_found") return null
        throw error
      }),
    getVersionPdf: (...args: Parameters<AssetsService["getVersionPdf"]>) => {
      const [principal, documentId, versionId, options] = args
      return resolveVersionPdfStream({
        deps,
        scope: toWorkspaceScope(principal, "get-pdf"),
        documentId,
        versionId,
        rangeHeader: options?.rangeHeader,
      })
    },
    buildAssetVariants: (scope, documentVersionId, leaseOwner) =>
      buildVariantsForVersion({ deps, scope, documentVersionId, leaseOwner }),
  }
}
