import type { CanonicalManifest } from "../../domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../domain/canonical/page.schema"
import {
  assertValidCanonicalPage,
  CanonicalValidationError,
  validateCanonicalManifest,
} from "../../domain/canonical/validate"
import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { assertVersionTransition } from "../../domain/publish/state-machine"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { LeaseHandle } from "../ports/lease"
import type { PublishStore } from "./store"

const MAX_CANONICAL_BLOB_BYTES = 16 * 1024 * 1024
const ARTIFACT_STATUSES = new Set(["ok", "blank", "partial", "refused"])

export interface StagePageResult {
  readonly blobSha256: string
  readonly artifactId: Id<"art"> | null
  readonly itemCount: number
}

export interface FinalizeStagingResult {
  readonly manifestSha256: string
  readonly state: "staged" | "failed"
}

export interface StagingDeps {
  readonly store: PublishStore
  readonly blobs: BlobStore
  readonly clock: Clock
  readonly idGen: IdGen
}

export async function stageCanonicalPage(params: {
  readonly deps: StagingDeps
  readonly scope: WorkspaceScope
  readonly blobsLease: LeaseHandle
  readonly rawPage: CanonicalPage
}): Promise<StagePageResult> {
  const { deps, scope, blobsLease, rawPage } = params
  const page = assertValidCanonicalPage(rawPage)
  const bytes = new TextEncoder().encode(JSON.stringify(page))
  const putRef = await deps.blobs.put(scope, blobsLease, bytes, {
    mime: "application/json",
    maxBytes: MAX_CANONICAL_BLOB_BYTES,
  })
  const artifactId = ARTIFACT_STATUSES.has(page.status) ? deps.idGen.next("art") : null

  await deps.store.unitOfWork(scope, async (tx) => {
    await tx.upsertStagedCanonicalPage({
      page,
      blobSha256: putRef.sha256,
      artifactId,
      itemStatus: "staged",
    })
  })

  return {
    blobSha256: putRef.sha256,
    artifactId,
    itemCount: page.items.length,
  }
}

export async function finalizeVersionStaging(params: {
  readonly deps: StagingDeps
  readonly scope: WorkspaceScope
  readonly blobsLease: LeaseHandle
  readonly rawManifest: CanonicalManifest
}): Promise<FinalizeStagingResult> {
  const { deps, scope, blobsLease, rawManifest } = params
  const validated = validateCanonicalManifest(rawManifest)
  if (!validated.ok) {
    throw new CanonicalValidationError(validated.errors)
  }
  const manifest = validated.value
  const bytes = new TextEncoder().encode(JSON.stringify(manifest))
  const putRef = await deps.blobs.put(scope, blobsLease, bytes, {
    mime: "application/json",
    maxBytes: MAX_CANONICAL_BLOB_BYTES,
  })

  const allPagesFailed =
    manifest.pages.length > 0 && manifest.pages.every((p) => p.status === "failed")
  const nextState: "staged" | "failed" = allPagesFailed ? "failed" : "staged"
  const atIso = deps.clock.now().toISOString()

  await deps.store.unitOfWork(scope, async (tx) => {
    const snap = await tx.loadPublishSnapshot(manifest.documentVersionId)
    if (!snap) {
      throw new Error(`document_version ${manifest.documentVersionId} not found`)
    }
    assertVersionTransition(snap.version.state, nextState)
    await tx.finalizeManifestInTx({
      manifest,
      manifestSha256: putRef.sha256,
      nextState,
      atIso,
    })
  })

  return { manifestSha256: putRef.sha256, state: nextState }
}
