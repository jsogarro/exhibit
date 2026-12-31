import { canonicalizeJcs } from "../../domain/ai/jcs"
import type { CanonicalPage } from "../../domain/canonical/page.schema"
import { readCanonicalPage } from "../../domain/canonical/read"
import type { Hasher, Id } from "../../domain/ids"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import { readBlobJson } from "../publish/store"

export interface ExtractorFingerprintInput {
  readonly task: string
  readonly rowVersion: string
  readonly model: string
  readonly promptSha: string
  readonly schemaSha: string
  readonly rendererVersion: string
  readonly dpi: number
}

export interface ExtractionArtifactRecord {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"art">
  readonly extractorFingerprint: string
  readonly renderSha256: string
  readonly schemaVersion: number
  readonly blobSha256: string
  readonly status: "ok" | "blank" | "partial" | "refused"
  readonly createdAt: string
}

export interface ExtractionCacheLookup {
  readonly workspaceId: Id<"ws">
  readonly extractorFingerprint: string
  readonly renderSha256: string
}

export interface ExtractionCacheHit {
  readonly artifactId: Id<"art">
  readonly blobSha256: string
  readonly page: CanonicalPage
}

export interface ExtractionCacheStore {
  findReusableArtifact(lookup: ExtractionCacheLookup): Promise<ExtractionArtifactRecord | null>
}

export const REUSABLE_ARTIFACT_STATUSES: ReadonlySet<string> = new Set(["ok", "blank"])

export function isReusableArtifactStatus(status: string): boolean {
  return REUSABLE_ARTIFACT_STATUSES.has(status)
}

// R13: sha256(task, rowVersion, model, promptSha, schemaSha, rendererVersion, dpi)
export function computeExtractorFingerprint(
  input: ExtractorFingerprintInput,
  hasher: Hasher,
): string {
  return hasher.sha256(
    canonicalizeJcs({
      task: input.task,
      rowVersion: input.rowVersion,
      model: input.model,
      promptSha: input.promptSha,
      schemaSha: input.schemaSha,
      rendererVersion: input.rendererVersion,
      dpi: input.dpi,
    }),
  )
}

export function computeExtractionCacheKey(
  fingerprint: string,
  inputSha256: string,
  hasher: Hasher,
): string {
  return hasher.sha256(`${fingerprint}:${inputSha256}`)
}

export async function lookupCachedPage(params: {
  readonly store: ExtractionCacheStore
  readonly blobs: BlobStore
  readonly scope: WorkspaceScope
  readonly extractorFingerprint: string
  readonly renderSha256: string
}): Promise<ExtractionCacheHit | null> {
  const { store, blobs, scope, extractorFingerprint, renderSha256 } = params
  const artifact = await store.findReusableArtifact({
    workspaceId: scope.workspaceId,
    extractorFingerprint,
    renderSha256,
  })
  if (!artifact || !isReusableArtifactStatus(artifact.status)) {
    return null
  }
  if (!(await blobs.exists(scope, artifact.blobSha256))) {
    return null
  }
  try {
    const raw = await readBlobJson(blobs, scope, artifact.blobSha256)
    const page = readCanonicalPage(raw)
    return { artifactId: artifact.id, blobSha256: artifact.blobSha256, page }
  } catch {
    return null
  }
}
