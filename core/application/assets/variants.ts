import { createHash } from "node:crypto"

import sharp from "sharp"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { SqlWriterLike } from "../deletion/types"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { LeaseHandle, LeaseStore } from "../ports/lease"
import {
  buildAssetHeaders,
  PNG_MIME,
  readStreamToBuffer,
  sanitizeDispositionFilename,
  type StreamedAssetResult,
} from "./helpers"

export interface VariantBuilderDeps {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly assetWidths: readonly number[]
  readonly leaseTtlMs: number
}

interface CropWorkItem {
  readonly pageNo: number
  readonly srcBuf: Buffer
  readonly targetWidths: readonly number[]
}

async function collectVariantWork(
  deps: VariantBuilderDeps,
  scope: WorkspaceScope,
  documentVersionId: Id<"dv">,
): Promise<readonly CropWorkItem[]> {
  const crops = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select iv.page_no, iv.crop_sha256, b.size_bytes, b.mime
         from item_version iv
         join blob b on b.workspace_id = iv.workspace_id and b.sha256 = iv.crop_sha256
         where iv.workspace_id = ? and iv.document_version_id = ? and iv.crop_sha256 is not null`,
      )
      .all(scope.workspaceId, documentVersionId) as {
      readonly page_no: number
      readonly crop_sha256: string
      readonly size_bytes: number
      readonly mime: string
    }[],
  )

  const work: CropWorkItem[] = []
  for (const crop of crops) {
    const srcStream = await deps.blobs.get(scope, {
      workspaceId: scope.workspaceId,
      sha256: crop.crop_sha256,
      sizeBytes: crop.size_bytes,
      mime: crop.mime,
    })
    const srcBuf = await readStreamToBuffer(srcStream)
    const meta = await sharp(srcBuf).metadata()
    const srcWidth = meta.width
    const targetWidths = deps.assetWidths.filter((w) => w < srcWidth)
    if (targetWidths.length > 0) {
      work.push({ pageNo: crop.page_no, srcBuf, targetWidths })
    }
  }
  return work
}

async function writeVariantsUnderLease(params: {
  readonly deps: VariantBuilderDeps
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
  readonly lease: LeaseHandle
  readonly work: readonly CropWorkItem[]
}): Promise<number> {
  const { deps, scope, documentVersionId, lease, work } = params
  const rows: { readonly id: Id<"ast">; readonly sha256: string; readonly pageNo: number; readonly width: number; readonly height: number }[] = []
  for (const item of work) {
    for (const width of item.targetWidths) {
      const resized = await sharp(item.srcBuf)
        .resize({ width, withoutEnlargement: true })
        .png()
        .toBuffer({ resolveWithObject: true })
      const ref = await deps.blobs.put(scope, lease, new Uint8Array(resized.data), {
        mime: PNG_MIME,
        maxBytes: 25 * 1024 * 1024,
      })
      rows.push({
        id: deps.idGen.next("ast"),
        sha256: ref.sha256,
        pageNo: item.pageNo,
        width: resized.info.width,
        height: resized.info.height,
      })
    }
  }
  if (rows.length > 0) {
    const nowIso = deps.clock.now().toISOString()
    await deps.writer.write((db) => {
      const ins = db.prepare(
        `insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at)
         values (?, ?, ?, 'crop_variant', ?, 'image/png', ?, ?, ?, 120, ?)`,
      )
      for (const r of rows) {
        ins.run(scope.workspaceId, r.id, documentVersionId, r.sha256, r.pageNo, r.width, r.height, nowIso)
      }
    })
  }
  return rows.length
}

export interface RawCropRow {
  readonly item_version_id: Id<"itv">
  readonly document_version_id: Id<"dv">
  readonly page_no: number
  readonly title: string
  readonly crop_sha256: string
  readonly size_bytes: number
  readonly mime: string
}

async function lookupCachedVariant(params: {
  readonly deps: VariantBuilderDeps
  readonly scope: WorkspaceScope
  readonly itemId: string
  readonly row: RawCropRow
  readonly requestedWidth: number
  readonly download?: boolean
}): Promise<StreamedAssetResult | null> {
  const { deps, scope, itemId, row, requestedWidth, download } = params
  const variant = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select a.sha256, a.mime, a.width, a.height, a.dpi, b.size_bytes
         from asset a
         join blob b on b.workspace_id = a.workspace_id and b.sha256 = a.sha256
         where a.workspace_id = ? and a.document_version_id = ? and a.kind = 'crop_variant'
           and a.page_no = ? and a.width = ?
           and not exists (select 1 from item_version other
             where other.workspace_id = a.workspace_id and other.document_version_id = a.document_version_id
               and other.page_no = a.page_no and other.crop_sha256 is not ?)
         limit 1`,
      )
      .get(scope.workspaceId, row.document_version_id, row.page_no, requestedWidth, row.crop_sha256) as
      | { readonly sha256: string; readonly mime: string; readonly width: number; readonly height: number | null; readonly dpi: number | null; readonly size_bytes: number }
      | undefined,
  )
  if (!variant) return null
  const stream = await deps.blobs.get(scope, {
    workspaceId: scope.workspaceId,
    sha256: variant.sha256,
    sizeBytes: variant.size_bytes,
    mime: variant.mime,
  })
  return {
    status: 200,
    body: stream,
    headers: buildAssetHeaders({
      mime: variant.mime,
      sha256: variant.sha256,
      filename: `${sanitizeDispositionFilename(row.title, itemId)}-${String(requestedWidth)}w.png`,
      download,
      width: variant.width,
      height: variant.height,
      dpi: variant.dpi,
      totalBytes: variant.size_bytes,
    }),
  }
}

export async function serveResizedItemCrop(params: {
  readonly deps: VariantBuilderDeps
  readonly scope: WorkspaceScope
  readonly itemId: string
  readonly row: RawCropRow
  readonly requestedWidth: number
  readonly download?: boolean
}): Promise<StreamedAssetResult | null> {
  const cached = await lookupCachedVariant(params)
  if (cached) return cached

  // In-memory resize with sharp: writes NO catalog row and NO blob (AC-144 FC7, D114)
  const { deps, scope, itemId, row, requestedWidth, download } = params
  const srcStream = await deps.blobs.get(scope, {
    workspaceId: scope.workspaceId,
    sha256: row.crop_sha256,
    sizeBytes: row.size_bytes,
    mime: row.mime,
  })
  const resized = await sharp(await readStreamToBuffer(srcStream))
    .resize({ width: requestedWidth, withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true }).catch(() => null)
  if (!resized) return null
  const outSha = createHash("sha256").update(resized.data).digest("hex")
  return {
    status: 200,
    body: new Uint8Array(resized.data),
    headers: buildAssetHeaders({
      mime: PNG_MIME,
      sha256: outSha,
      filename: `${sanitizeDispositionFilename(row.title, itemId)}-${String(requestedWidth)}w.png`,
      download,
      width: resized.info.width,
      height: resized.info.height,
      totalBytes: resized.data.byteLength,
    }),
  }
}

export async function buildVariantsForVersion(params: {
  readonly deps: VariantBuilderDeps
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
  readonly leaseOwner: string
}): Promise<{ readonly variantsWritten: number }> {
  const work = await collectVariantWork(params.deps, params.scope, params.documentVersionId)
  if (work.length === 0) return { variantsWritten: 0 }

  const lease = await params.deps.leases.acquire("blobs", params.leaseOwner, params.deps.leaseTtlMs)
  if (!lease) return { variantsWritten: 0 }
  try {
    const variantsWritten = await writeVariantsUnderLease({
      deps: params.deps,
      scope: params.scope,
      documentVersionId: params.documentVersionId,
      lease,
      work,
    })
    return { variantsWritten }
  } finally {
    await params.deps.leases.release(lease.name, lease.ownerId, lease.epoch)
  }
}
