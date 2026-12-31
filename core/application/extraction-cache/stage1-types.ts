import type { PrivacyLevel } from "../../domain/ai/privacy"
import type { CanonicalPage, CanonicalWarning, PageStatus } from "../../domain/canonical/page.schema"
import type { Clock } from "../../domain/clock"
import type { DetectedItem } from "../../domain/extraction/stage1/prompt"
import type { Hasher, Id, IdGen } from "../../domain/ids"
import type { PreviousItemRef } from "../../domain/matching/items"
import type { BlobStore } from "../ports/blob"
import type { Gateway, UsageMeter } from "../ports/gateway"
import type { LeaseHandle } from "../ports/lease"
import type { PdfProcessor } from "../ports/pdf"
import type { SandboxRunner } from "../ports/sandbox"
import type { PublishService } from "../publish"
import type { IngestStore } from "../ingest/inbox"
import type { ExtractionCacheStore } from "./index"

export interface VersionExtractContextRow {
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly versionNo: number
  readonly pdfSha256: string
  readonly pageCount: number | null
  readonly state: string
  readonly budgetMicros: number | null
  readonly inboxItemId: Id<"up"> | null
  readonly previousPublishedVersionId: Id<"dv"> | null
}

export interface StagedPageRecord {
  readonly pageNo: number
  readonly status: PageStatus
  readonly artifactId: Id<"art"> | null
  readonly blobSha256: string | null
  readonly renderSha256: string | null
  readonly imageSha256: string | null
  readonly textSha256: string | null
  readonly itemCount: number
}

export interface Stage1Store {
  readonly cache: ExtractionCacheStore
  loadVersionContext(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<VersionExtractContextRow | null>
  listPreviousLiveItems(workspaceId: Id<"ws">, previousVersionId: Id<"dv">): Promise<readonly PreviousItemRef[]>
  listStagedPages(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly StagedPageRecord[]>
  listClaimedItemIds(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly Id<"itm">[]>
  isJobCancelRequested(workspaceId: Id<"ws">, jobId: Id<"job">): Promise<boolean>
  markVersionExtracting(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId: Id<"up"> | null
    readonly extractorFingerprint: string
    readonly nowIso: string
  }): Promise<void>
  markVersionNeedsReview(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId: Id<"up"> | null
    readonly reason: string
    readonly message: string
    readonly nowIso: string
  }): Promise<void>
  markVersionFailed?(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId: Id<"up"> | null
    readonly nowIso: string
  }): Promise<void>
  recordPageAssets(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly pageNo: number
    readonly imageSha256: string | null
    readonly cropSha256s: readonly string[]
    readonly nowIso: string
  }): Promise<void>
  clearPageItemsForRetry(workspaceId: Id<"ws">, documentVersionId: Id<"dv">, pageNo: number): Promise<void>
  upsertLiveRetryPage(params: {
    readonly workspaceId: Id<"ws">
    readonly page: CanonicalPage
    readonly blobSha256: string
    readonly artifactId: Id<"art"> | null
    readonly nowIso: string
    readonly supersedeExisting?: boolean
  }): Promise<void>
  updatePublishedManifest(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly manifestSha256: string
    readonly nowIso: string
  }): Promise<void>
  enqueuePublishVersion(params: {
    readonly workspaceId: Id<"ws">
    readonly documentId: Id<"doc">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId: Id<"up"> | null
    readonly nowIso: string
  }): Promise<Id<"job">>
  findOtherPublishedByPdfSha(
    workspaceId: Id<"ws">,
    documentVersionId: Id<"dv">,
    pdfSha256: string,
  ): Promise<{ readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> } | null>
  markDuplicateAtPublishInTx(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId: Id<"up"> | null
    readonly duplicateOfDocumentId: Id<"doc">
    readonly nowIso: string
  }): Promise<void>
}

export interface Stage1Deps {
  readonly dataRoot: string
  readonly privacyLevel: PrivacyLevel
  readonly store: Stage1Store
  readonly ingestStore: IngestStore
  readonly blobs: BlobStore
  readonly gateway: Gateway
  readonly usageMeter: UsageMeter
  readonly publish: PublishService
  readonly pdf: PdfProcessor
  readonly sandbox: SandboxRunner
  readonly clock: Clock
  readonly hasher: Hasher
  readonly idGen: IdGen
  readonly withBlobsLease: <T>(ownerId: string, fn: (lease: LeaseHandle) => Promise<T>) => Promise<T>
  readonly batchCommitSize?: number
  readonly rendererVersion?: string
}

export interface ExtractVersionInput {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly leaseOwner: string
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly inboxItemId?: Id<"up"> | null
  readonly signal: AbortSignal
  readonly onProgress?: (info: { readonly done: number; readonly total: number }) => Promise<void> | void
  readonly onWarning?: (info: { readonly page: number; readonly code: string }) => Promise<void> | void
}

export interface ExtractPagesInput extends ExtractVersionInput {
  readonly pages: readonly number[]
  readonly force?: boolean
}

export interface ExtractVersionOutcome {
  readonly status: "staged" | "needs_review" | "canceled" | "failed"
  readonly pagesProcessed: number
  readonly pagesReused: number
  readonly gatewayCalls: number
  readonly publishJobId?: Id<"job">
}

export interface PreparedItemArtifact {
  readonly detected: DetectedItem
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly ordinal: number
  readonly cropPath: string | null
  readonly cropIsPageFallback: boolean
}

export interface PreparedPageWork {
  readonly pageNo: number
  readonly widthPt: number | null
  readonly heightPt: number | null
  readonly pageText: string
  readonly jpegPath: string
  readonly jpegBytes: Uint8Array
  readonly renderSha256: string
  readonly status: PageStatus
  readonly failureReason: string | null
  readonly itemsDropped: number
  readonly warnings: readonly CanonicalWarning[]
  readonly reusedPage: CanonicalPage | null
  readonly freshItems: readonly PreparedItemArtifact[]
}
