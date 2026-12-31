import type { CanonicalManifest } from "../../domain/canonical/manifest.schema"
import type { CanonicalPage, PageStatus } from "../../domain/canonical/page.schema"
import type { Id } from "../../domain/ids"
import type { DisplayIndexState } from "../../domain/publish/display-state"
import type { VersionState } from "../../domain/publish/state-machine"
import type { BlobStore } from "../ports/blob"
import type { AuditEventInput, WorkspaceScope } from "../ports/catalog"
import type { JobRow, NewJob } from "../ports/jobs"

export interface PublishPageSnapshot {
  readonly pageNo: number
  readonly status: PageStatus
  readonly artifactId: Id<"art"> | null
  readonly blobSha256: string | null
}

export interface PublishItemSnapshot {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly kind: "chart" | "table"
  readonly pageNo: number
  readonly ordinal: number
  readonly title: string
}

export interface PublishSnapshot {
  readonly documentId: Id<"doc">
  readonly documentDeletedAt: string | null
  readonly publishedVersionId: Id<"dv"> | null
  readonly workspaceSettingsJson: string
  readonly version: {
    readonly id: Id<"dv">
    readonly versionNo: number
    readonly state: VersionState
    readonly manifestSha256: string | null
    readonly publishBlockersJson: string | null
    readonly extractorFingerprint: string | null
  }
  readonly pages: readonly PublishPageSnapshot[]
  readonly stagedItems: readonly PublishItemSnapshot[]
  readonly previousVersionId: Id<"dv"> | null
  readonly previousPages: readonly { readonly pageNo: number; readonly status: PageStatus }[]
  readonly previousLiveItems: readonly PublishItemSnapshot[]
  readonly indexState: DisplayIndexState | null
}

export interface FlipPublishedVersionInput {
  readonly documentId: Id<"doc">
  readonly newVersionId: Id<"dv">
  readonly previousVersionId: Id<"dv"> | null
  readonly warningsJson: string
  readonly publishedAt: string
  readonly isRollback?: boolean
}

export interface FlipPublishedVersionResult {
  readonly publishSeq: number
  readonly retiredItemIds: readonly Id<"itm">[]
}

export interface PublishTx {
  checkLeaseEpoch(name: string, expectedEpoch: number): Promise<void>
  loadPublishSnapshot(documentVersionId: Id<"dv">): Promise<PublishSnapshot | null>
  recordPublishBlockers(
    documentVersionId: Id<"dv">,
    blockersJson: string,
    warningsJson: string,
  ): Promise<void>
  flipPublishedVersion(input: FlipPublishedVersionInput): Promise<FlipPublishedVersionResult>
  upsertStagedCanonicalPage(params: {
    readonly page: CanonicalPage
    readonly blobSha256: string
    readonly artifactId: Id<"art"> | null
    readonly itemStatus: "staged" | "live" | "superseded"
  }): Promise<void>
  finalizeManifestInTx(params: {
    readonly manifest: CanonicalManifest
    readonly manifestSha256: string
    readonly nextState: "staged" | "failed"
    readonly atIso: string
  }): Promise<void>
  readonly jobs: {
    enqueue(job: NewJob): Promise<{ readonly job: JobRow; readonly created: boolean }>
  }
  readonly audit: {
    append(event: AuditEventInput): Promise<void>
  }
}

export interface PublishStore {
  readPublishSnapshot(
    scope: WorkspaceScope,
    documentVersionId: Id<"dv">,
  ): Promise<PublishSnapshot | null>
  unitOfWork<T>(scope: WorkspaceScope, fn: (tx: PublishTx) => Promise<T>): Promise<T>
}

export interface ProjectionVersionTarget {
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly state: VersionState
  readonly manifestSha256: string
}

export interface CorrectionRow {
  readonly id: Id<"cor">
  readonly itemVersionId: Id<"itv">
  readonly targetType: "cell" | "observation" | "item_field"
  readonly targetKey: string
  readonly newValueJson: string
}

export interface ProjectionTx {
  upsertCanonicalPageInPlace(params: {
    readonly page: CanonicalPage
    readonly blobSha256: string
    readonly artifactId: Id<"art"> | null
    readonly itemStatus: "staged" | "live" | "superseded"
  }): Promise<void>
  linkTableContinuations(pages: readonly CanonicalPage[]): Promise<void>
  listActiveCorrections(documentVersionId: Id<"dv">): Promise<readonly CorrectionRow[]>
  applyCellCorrection(params: {
    readonly itemVersionId: Id<"itv">
    readonly row: number
    readonly col: number
    readonly patch: Readonly<Record<string, unknown>>
  }): Promise<boolean>
  applyObservationCorrection(params: {
    readonly seriesId: Id<"ser">
    readonly xOrd: number
    readonly patch: Readonly<Record<string, unknown>>
  }): Promise<boolean>
  applyItemFieldCorrection(params: {
    readonly itemVersionId: Id<"itv">
    readonly field: string
    readonly value: string | null
  }): Promise<boolean>
  reconcileCorpusStats(nowIso: string): Promise<void>
}

export interface ProjectionStore {
  listManifestVersions(filter?: {
    readonly workspaceId?: Id<"ws">
    readonly documentVersionId?: Id<"dv">
  }): Promise<readonly ProjectionVersionTarget[]>
  unitOfWork<T>(workspaceId: Id<"ws">, fn: (tx: ProjectionTx) => Promise<T>): Promise<T>
}

export async function readBlobJson(
  blobs: BlobStore,
  scope: WorkspaceScope,
  sha256: string,
): Promise<unknown> {
  const stream = await blobs.get(
    scope,
    { workspaceId: scope.workspaceId, sha256, sizeBytes: 0, mime: "application/json" },
    { verify: true },
  )
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder("utf-8").decode(combined)) as unknown
}
