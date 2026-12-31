import { existsSync, readFileSync } from "node:fs"

import {
  CANONICAL_MANIFEST_SCHEMA_ID,
  CANONICAL_MANIFEST_SCHEMA_VERSION,
  type CanonicalManifest,
  type ManifestPageEntry,
} from "../../domain/canonical/manifest.schema"
import {
  CANONICAL_PAGE_SCHEMA_ID,
  CANONICAL_PAGE_SCHEMA_VERSION,
  type CanonicalItem,
  type CanonicalPage,
} from "../../domain/canonical/page.schema"
import { buildSearchDocument, toBox } from "../../domain/extraction/stage1/parse"
import { RENDER_DPI } from "../../domain/extraction/stage1/prompt"
import type { Id } from "../../domain/ids"
import type { WorkspaceScope } from "../ports/catalog"
import type { LeaseHandle } from "../ports/lease"
import type { PreparedPageWork, Stage1Deps, StagedPageRecord, VersionExtractContextRow } from "./stage1-types"

const MAX_ASSET_BYTES = 64 * 1024 * 1024
const ARTIFACT_STATUSES = new Set(["ok", "blank", "partial", "refused"])

function mapFreshItemsToCanonical(
  work: PreparedPageWork,
  imageSha256: string,
  cropShas: readonly string[],
): CanonicalItem[] {
  return work.freshItems.map((fi, idx) => ({
    itemId: fi.itemId,
    itemVersionId: fi.itemVersionId,
    pageNo: work.pageNo,
    ordinal: fi.ordinal,
    kind: fi.detected.kind,
    bbox: toBox(fi.detected.box_2d) ?? { x: 0, y: 0, w: 1, h: 1 },
    title: fi.detected.title,
    titlePrinted: fi.detected.title_printed,
    caption: fi.detected.caption ?? null,
    parentFigureTitle: fi.detected.parent_figure_title ?? null,
    panelLabel: fi.detected.panel_label ?? null,
    summary: fi.detected.summary,
    searchText: buildSearchDocument(fi.detected),
    cropSha256: cropShas[idx] ?? imageSha256,
    cropIsPageFallback: fi.cropIsPageFallback,
    extractionMethod: "stage1-vlm",
    extractionStatus: "figures_only",
    footnotes: [],
    injectionSuspect: false,
    warnings: [],
  }))
}

function buildCanonicalPageFromWork(params: {
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly work: PreparedPageWork
  readonly imageSha256: string
  readonly textSha256: string | null
  readonly cropShas: readonly string[]
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
}): CanonicalPage {
  const { scope, documentId, documentVersionId, work, imageSha256, textSha256, cropShas } = params
  if (work.reusedPage) {
    return { ...work.reusedPage, imageSha256, textSha256, renderSha256: work.renderSha256 }
  }
  return {
    schema: CANONICAL_PAGE_SCHEMA_ID,
    schemaVersion: CANONICAL_PAGE_SCHEMA_VERSION,
    workspaceId: scope.workspaceId,
    documentId,
    documentVersionId,
    pageNo: work.pageNo,
    widthPt: work.widthPt,
    heightPt: work.heightPt,
    rotation: 0,
    hasText: work.pageText.trim().length > 0,
    textSha256,
    imageSha256,
    renderSha256: work.renderSha256,
    status: work.status,
    failureReason: work.failureReason,
    itemsDropped: work.itemsDropped,
    extractorFingerprint: params.extractorFingerprint,
    routePolicyVersion: params.routePolicyVersion,
    warnings: [...work.warnings],
    items: mapFreshItemsToCanonical(work, imageSha256, cropShas),
  }
}

async function putPageBlobs(params: {
  readonly deps: Stage1Deps
  readonly scope: WorkspaceScope
  readonly lease: LeaseHandle
  readonly work: PreparedPageWork
}): Promise<{ readonly imageSha256: string; readonly textSha256: string | null; readonly cropShas: readonly string[] }> {
  const { deps, scope, lease, work } = params
  // Under the active blobs lease, skip rewriting content-addressed blobs already present on disk and in the catalog.
  const imageSha256 = (await deps.blobs.exists(scope, work.renderSha256))
    ? work.renderSha256
    : (await deps.blobs.put(scope, lease, work.jpegBytes, {
        mime: "image/jpeg",
        maxBytes: MAX_ASSET_BYTES,
        expectedSha256: work.renderSha256,
      })).sha256
  let textSha256: string | null = null
  if (work.pageText.length > 0) {
    const textBytes = new TextEncoder().encode(work.pageText)
    const expectedTextSha = deps.hasher.sha256(textBytes)
    textSha256 = (await deps.blobs.exists(scope, expectedTextSha))
      ? expectedTextSha
      : (await deps.blobs.put(scope, lease, textBytes, {
          mime: "text/plain",
          maxBytes: MAX_ASSET_BYTES,
          expectedSha256: expectedTextSha,
        })).sha256
  }
  const cropShas: string[] = []
  for (const fi of work.freshItems) {
    if (fi.cropPath && existsSync(fi.cropPath)) {
      const cropRef = await deps.blobs.put(scope, lease, new Uint8Array(readFileSync(fi.cropPath)), {
        mime: "image/jpeg",
        maxBytes: MAX_ASSET_BYTES,
      })
      cropShas.push(cropRef.sha256)
    } else {
      cropShas.push(imageSha256)
    }
  }
  return { imageSha256, textSha256, cropShas }
}

async function persistSinglePageUnderLease(params: {
  readonly deps: Stage1Deps
  readonly scope: WorkspaceScope
  readonly lease: LeaseHandle
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly work: PreparedPageWork
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
  readonly isLiveRetry: boolean
  readonly nowIso: string
  readonly onLivePageCommitted?: () => void
}): Promise<boolean> {
  const { deps, scope, lease, documentId, documentVersionId, work, isLiveRetry, nowIso } = params
  const pageStatus = work.reusedPage?.status ?? work.status
  if (isLiveRetry && (pageStatus === "failed" || pageStatus === "refused")) {
    return false
  }
  const { imageSha256, textSha256, cropShas } = await putPageBlobs({ deps, scope, lease, work })
  const canonicalPage = buildCanonicalPageFromWork({
    scope, documentId, documentVersionId, work, imageSha256, textSha256, cropShas,
    extractorFingerprint: params.extractorFingerprint,
    routePolicyVersion: params.routePolicyVersion,
  })
  if (isLiveRetry) {
    const pageBlob = await deps.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(canonicalPage)), {
      mime: "application/json",
      maxBytes: MAX_ASSET_BYTES,
    })
    const artifactId = ARTIFACT_STATUSES.has(canonicalPage.status) ? deps.idGen.next("art") : null
    await deps.store.upsertLiveRetryPage({
      workspaceId: scope.workspaceId,
      page: canonicalPage,
      blobSha256: pageBlob.sha256,
      artifactId,
      nowIso,
      supersedeExisting: true,
    })
    params.onLivePageCommitted?.()
  } else {
    await deps.store.clearPageItemsForRetry(scope.workspaceId, documentVersionId, work.pageNo)
    await deps.publish.stagePage(scope, lease, canonicalPage)
  }
  const distinctCropShas = Array.from(
    new Set(canonicalPage.items.map((i) => i.cropSha256).filter((s): s is string => typeof s === "string" && s.length === 64)),
  )
  await deps.store.recordPageAssets({ workspaceId: scope.workspaceId, documentVersionId, pageNo: work.pageNo, imageSha256, cropSha256s: distinctCropShas, nowIso })
  return true
}

export async function commitPageBatchUnderLease(params: {
  readonly deps: Stage1Deps
  readonly scope: WorkspaceScope
  readonly leaseOwner: string
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly batch: readonly PreparedPageWork[]
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
  readonly isLiveRetry: boolean
  readonly onLivePageCommitted?: () => void
}): Promise<number> {
  if (params.batch.length === 0) return 0
  let committed = 0
  await params.deps.withBlobsLease(params.leaseOwner, async (lease) => {
    const nowIso = params.deps.clock.now().toISOString()
    for (const work of params.batch) {
      if (await persistSinglePageUnderLease({ ...params, lease, work, nowIso })) {
        committed += 1
      }
    }
  })
  return committed
}

function buildManifestPages(stagedPages: readonly StagedPageRecord[], totalPages: number): ManifestPageEntry[] {
  const byPageNo = new Map(stagedPages.map((p) => [p.pageNo, p]))
  return Array.from({ length: totalPages }, (_, idx) => {
    const rec = byPageNo.get(idx + 1)
    return {
      pageNo: idx + 1,
      status: rec?.status ?? "pending",
      pageBlobSha256: rec?.blobSha256 ?? null,
      artifactId: rec?.artifactId ?? null,
      renderSha256: rec?.renderSha256 ?? null,
      imageSha256: rec?.imageSha256 ?? null,
      textSha256: rec?.textSha256 ?? null,
      itemCount: rec?.itemCount ?? 0,
    }
  })
}

export async function buildAndFinalizeManifest(params: {
  readonly deps: Stage1Deps
  readonly scope: WorkspaceScope
  readonly leaseOwner: string
  readonly ctxRow: VersionExtractContextRow
  readonly totalPages: number
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
  readonly rendererVersion: string
  readonly isLiveRetry: boolean
}): Promise<{ readonly state: "staged" | "failed" }> {
  const { deps, scope, leaseOwner, ctxRow, totalPages, isLiveRetry } = params
  const stagedPages = await deps.store.listStagedPages(scope.workspaceId, ctxRow.documentVersionId)
  const manifest: CanonicalManifest = {
    schema: CANONICAL_MANIFEST_SCHEMA_ID,
    schemaVersion: CANONICAL_MANIFEST_SCHEMA_VERSION,
    workspaceId: scope.workspaceId,
    documentId: ctxRow.documentId,
    documentVersionId: ctxRow.documentVersionId,
    versionNo: ctxRow.versionNo,
    pdfSha256: ctxRow.pdfSha256,
    pageCount: totalPages,
    extractorFingerprint: params.extractorFingerprint,
    routePolicyVersion: params.routePolicyVersion,
    renderer: { name: "poppler", version: params.rendererVersion, dpi: RENDER_DPI },
    createdAt: deps.clock.now().toISOString(),
    pages: buildManifestPages(stagedPages, totalPages),
  }
  let finalState: "staged" | "failed" = "staged"
  await deps.withBlobsLease(leaseOwner, async (lease) => {
    if (isLiveRetry) {
      const putRef = await deps.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(manifest)), {
        mime: "application/json",
        maxBytes: MAX_ASSET_BYTES,
      })
      await deps.store.updatePublishedManifest({ workspaceId: scope.workspaceId, documentVersionId: ctxRow.documentVersionId, manifestSha256: putRef.sha256, nowIso: deps.clock.now().toISOString() })
    } else {
      finalState = (await deps.publish.finalizeStaging(scope, lease, manifest)).state
    }
  })
  return { state: finalState }
}
