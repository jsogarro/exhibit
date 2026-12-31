import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"
import * as path from "node:path"

import type { Id } from "../../domain/ids"
import type { RejectCode } from "../../domain/ingest/caps"
import type { DensityProfile, IngestEstimate } from "../../domain/ingest/estimate"
import type { InboxState } from "../../domain/ingest/inbox-state"
import type { Principal } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"
import type { SandboxLevel } from "../ports/sandbox"

export class IngestError extends Error {
  readonly status: number
  readonly code: string
  readonly title: string
  readonly duplicateOfDocumentId?: Id<"doc">
  readonly rejectionCode?: RejectCode

  constructor(params: {
    readonly status: number
    readonly code: string
    readonly title: string
    readonly detail?: string
    readonly duplicateOfDocumentId?: Id<"doc">
    readonly rejectionCode?: RejectCode
  }) {
    super(params.detail ?? params.title)
    this.name = "IngestError"
    this.status = params.status
    this.code = params.code
    this.title = params.title
    this.duplicateOfDocumentId = params.duplicateOfDocumentId
    this.rejectionCode = params.rejectionCode
  }
}

export interface InboxItemRecord {
  readonly workspaceId: Id<"ws">; readonly id: Id<"up">; readonly batchId: Id<"upb"> | null
  readonly sourceId: Id<"src">; readonly locator: string; readonly filename: string
  readonly sizeBytes: number | null; readonly declaredBytes: number | null
  readonly sha256: string | null; readonly declaredSha256: string | null
  readonly state: InboxState; readonly rejectionCode: string | null
  readonly duplicateOfDocumentId: Id<"doc"> | null; readonly documentId: Id<"doc"> | null
  readonly documentVersionId: Id<"dv"> | null; readonly estimateJson: string | null
  readonly reservedBytes: number; readonly writtenBytes: number; readonly reservedAt: string | null
  readonly expiresAt: string | null; readonly approvedBy: Id<"usr"> | null; readonly approvedAt: string | null
  readonly createdAt: string; readonly updatedAt: string
}

export interface DuplicateMatch {
  readonly documentId: Id<"doc">; readonly sourceId: Id<"src">
  readonly locator: string; readonly sameDocument: boolean
}

export interface FolderSourceRecord {
  readonly workspaceId: Id<"ws">; readonly id: Id<"src">
  readonly kind: "upload" | "local_folder" | "s3_prefix"; readonly name: string
  readonly configJson: string; readonly state: "active" | "paused" | "error"
  readonly lastSyncAt: string | null; readonly lastError: string | null; readonly createdAt: string
}

export interface ExistingSourceDoc {
  readonly documentId: Id<"doc">; readonly locator: string; readonly sha256: string | null; readonly trashed?: boolean
}

export interface PurgedSourceTombstone {
  readonly locator: string
  readonly sha256: string
}

export interface CompleteTxOutcome {
  readonly kind: "queued" | "duplicate" | "disk_full"
  readonly jobId?: Id<"job">; readonly duplicateOfDocumentId?: Id<"doc">; readonly sameDocument?: boolean
}

export interface PreflightFinalizeOutcome {
  readonly kind: "created" | "duplicate"; readonly documentId: Id<"doc">
  readonly documentVersionId?: Id<"dv">; readonly inboxState: InboxState; readonly budgetMicros: number | null
  readonly extractJobId?: Id<"job">
}

export interface CreateUploadSessionTxParams {
  readonly sourceId: Id<"src">; readonly batchId?: Id<"upb">; readonly maxFilesPerBatch: number
  readonly filename: string; readonly locator: string; readonly declaredBytes: number
  readonly declaredSha256: string; readonly expiresAt: string; readonly nowIso: string; readonly userId: Id<"usr">
}

export interface CompleteUploadTxParams {
  readonly inboxItemId: Id<"up">; readonly sourceId: Id<"src">; readonly locator: string
  readonly sha256: string; readonly sizeBytes: number; readonly pageCount: number
  readonly sandboxLevel: SandboxLevel; readonly estimate: IngestEstimate
  readonly needBytes: number; readonly freeBytes: number; readonly minFreeBytes: number
  readonly autoStart: boolean; readonly nowIso: string; readonly afterEnqueueInTx?: () => void
}

export interface FinalizePreflightTxParams {
  readonly inboxItemId: Id<"up">; readonly sourceId: Id<"src">; readonly locator: string
  readonly sha256: string; readonly sizeBytes: number; readonly pageCount: number
  readonly sandboxLevel: SandboxLevel; readonly estimate: IngestEstimate
  readonly autoApprove: boolean; readonly budgetMicros: number | null; readonly nowIso: string
}

export interface DuplicateQuery {
  readonly workspaceId: Id<"ws">; readonly sha256: string; readonly sourceId: Id<"src">
  readonly locator: string; readonly excludeInboxId?: Id<"up">
}

export interface IngestStore {
  getWorkspaceSettingsJson(workspaceId: Id<"ws">): Promise<string | null>
  ensureUploadSource(scope: WorkspaceScope, nowIso: string): Promise<Id<"src">>
  createUploadSessionInTx(scope: WorkspaceScope, params: CreateUploadSessionTxParams): Promise<{ readonly id: Id<"up">; readonly batchId: Id<"upb">; readonly expiresAt: string }>
  getInboxItem(workspaceId: Id<"ws">, id: Id<"up">): Promise<InboxItemRecord | null>
  recordUploadedContentInTx(scope: WorkspaceScope, params: { readonly id: Id<"up">; readonly sizeBytes: number; readonly sha256: string; readonly nowIso: string }): Promise<void>
  rejectInboxItemInTx(scope: WorkspaceScope, params: { readonly id: Id<"up">; readonly rejectionCode: RejectCode; readonly reason: string; readonly nowIso: string }): Promise<void>
  findDuplicateBySha256(query: DuplicateQuery): Promise<DuplicateMatch | null>
  completeUploadInTx(scope: WorkspaceScope, params: CompleteUploadTxParams): Promise<CompleteTxOutcome>
  finalizePreflightInTx(scope: WorkspaceScope, params: FinalizePreflightTxParams): Promise<PreflightFinalizeOutcome>
  advanceWrittenBytes(params: { readonly workspaceId: Id<"ws">; readonly inboxItemId: Id<"up">; readonly deltaBytes: number; readonly nowIso: string }): Promise<void>
  transitionInboxState(params: { readonly workspaceId: Id<"ws">; readonly inboxItemId: Id<"up">; readonly nextState: InboxState; readonly nowIso?: string; readonly rejectionCode?: string | null }): Promise<void>
  reclaimDeadIngestingReservations(nowIso: string): Promise<number>
  expireStaleUploadSessions(nowIso: string): Promise<readonly Id<"up">[]>
  listLiveInboxIds(): Promise<ReadonlySet<string>>
  createSourceInTx(scope: WorkspaceScope, params: { readonly kind: "local_folder"; readonly name: string; readonly configJson: string; readonly userId: Id<"usr">; readonly nowIso: string }): Promise<FolderSourceRecord>
  getSource(workspaceId: Id<"ws">, id: Id<"src">): Promise<FolderSourceRecord | null>
  listSources(workspaceId: Id<"ws">): Promise<readonly FolderSourceRecord[]>
  updateSourceInTx(scope: WorkspaceScope, params: { readonly id: Id<"src">; readonly name?: string; readonly configJson?: string; readonly state?: "active" | "paused" | "error"; readonly nowIso: string }): Promise<FolderSourceRecord | null>
  deleteSourceInTx(scope: WorkspaceScope, id: Id<"src">, nowIso: string): Promise<boolean>
  enqueueSourceSyncInTx(scope: WorkspaceScope, sourceId: Id<"src">, nowIso: string): Promise<Id<"job">>
  listSourceDocuments(workspaceId: Id<"ws">, sourceId: Id<"src">): Promise<readonly ExistingSourceDoc[]>
  listPurgedSourceTombstones?(workspaceId: Id<"ws">): Promise<readonly PurgedSourceTombstone[]>
  moveDocumentLocatorInTx(scope: WorkspaceScope, params: { readonly documentId: Id<"doc">; readonly sourceId: Id<"src">; readonly newLocator: string; readonly nowIso: string }): Promise<void>
  markSourceSynced(params: { readonly workspaceId: Id<"ws">; readonly sourceId: Id<"src">; readonly nowIso: string; readonly error: string | null }): Promise<void>
}

export interface IngestService {
  readonly store: IngestStore
  readonly createUpload: (
    principal: Principal,
    input: { readonly filename: string; readonly bytes: number; readonly sha256: string; readonly contentType?: string; readonly batchId?: Id<"upb">; readonly sourceId?: Id<"src">; readonly locator?: string },
    ctx: { readonly requestId: string },
  ) => Promise<{ readonly id: Id<"up">; readonly batchId: Id<"upb">; readonly uploadUrl: string; readonly method: "PUT"; readonly expiresAt: string }>
  readonly uploadContent: (
    principal: Principal,
    input: { readonly inboxItemId: Id<"up">; readonly stream: ReadableStream<Uint8Array> | null },
    ctx: { readonly requestId: string },
  ) => Promise<{ readonly id: Id<"up">; readonly sha256: string; readonly sizeBytes: number; readonly state: "hashing" }>
  readonly completeUpload: (
    principal: Principal,
    input: { readonly inboxItemId: Id<"up">; readonly autoStart?: boolean },
    ctx: { readonly requestId: string; readonly afterEnqueueInTx?: () => void },
  ) => Promise<{ readonly inboxItemId: Id<"up">; readonly jobId: Id<"job">; readonly duplicate: false; readonly estimate: IngestEstimate }>
  readonly getUpload: (principal: Principal, inboxItemId: Id<"up">) => Promise<InboxItemRecord | null>
  readonly approveDocumentVersion: (
    principal: Principal,
    input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> },
    ctx: { readonly requestId: string },
  ) => Promise<{ readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly jobId: Id<"job">; readonly budgetMicros: number; readonly state: "queued" }>
  readonly listSources: (principal: Principal) => Promise<readonly FolderSourceRecord[]>
  readonly createFolderSource: (
    principal: Principal,
    input: { readonly name: string; readonly rootPath: string; readonly pollMinutes?: number },
    ctx: { readonly requestId: string },
  ) => Promise<FolderSourceRecord>
  readonly updateSource: (
    principal: Principal,
    input: { readonly sourceId: Id<"src">; readonly name?: string; readonly rootPath?: string; readonly pollMinutes?: number; readonly state?: "active" | "paused" },
    ctx: { readonly requestId: string },
  ) => Promise<FolderSourceRecord | null>
  readonly deleteSource: (principal: Principal, sourceId: Id<"src">, ctx: { readonly requestId: string }) => Promise<boolean>
  readonly triggerSourceSync: (principal: Principal, sourceId: Id<"src">, ctx: { readonly requestId: string }) => Promise<{ readonly sourceId: Id<"src">; readonly jobId: Id<"job"> }>
  readonly runPreflightJob: (
    ctx: { readonly workspaceId: Id<"ws">; readonly leaseOwner: string; readonly requestId: string },
    payload: { readonly inboxItemId: Id<"up">; readonly pageCount: number; readonly sandboxLevel: SandboxLevel; readonly estimate: IngestEstimate; readonly autoStart?: boolean },
  ) => Promise<PreflightFinalizeOutcome>
  readonly runSourceSyncJob: (
    ctx: { readonly workspaceId: Id<"ws">; readonly requestId: string },
    payload: { readonly sourceId: Id<"src">; readonly stabilityDelayMs?: number },
  ) => Promise<{
    readonly sourceId: Id<"src">
    readonly moved: number
    readonly enqueued: number
    readonly duplicates: number
    readonly unchanged: number
    readonly rejected: number
    readonly purgedSourcePresent: readonly string[]
  }>
  readonly runUploadGc: () => Promise<{ readonly expiredCount: number; readonly removedOrphans: readonly string[] }>
  readonly reclaimDeadReservations: () => Promise<number>
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertContainedInboxPath(dataRoot: string, filename: string): string {
  if (filename.length === 0 || filename.includes("/") || filename.includes("\\") || filename.includes("..") || hasAsciiControlChar(filename)) {
    throw new IngestError({ status: 400, code: "invalid_parameter", title: "Invalid inbox identifier" })
  }
  const inboxDir = path.resolve(dataRoot, "inbox")
  const resolved = path.resolve(inboxDir, filename)
  if (!resolved.startsWith(`${inboxDir}${path.sep}`)) {
    throw new IngestError({ status: 400, code: "invalid_parameter", title: "Invalid inbox path" })
  }
  return resolved
}

export function inboxFilePath(dataRoot: string, inboxItemId: string): string {
  return assertContainedInboxPath(dataRoot, inboxItemId)
}

export function inboxPartPath(dataRoot: string, inboxItemId: string): string {
  return assertContainedInboxPath(dataRoot, `${inboxItemId}.part`)
}

export async function sweepInboxOrphans(
  dataRoot: string,
  getLiveInboxIds: () => Promise<ReadonlySet<string>>,
): Promise<readonly string[]> {
  const inboxDir = path.join(dataRoot, "inbox")
  if (!existsSync(inboxDir)) return []
  const liveIds = await getLiveInboxIds()
  const removed: string[] = []
  for (const entry of readdirSync(inboxDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const baseId = entry.name.endsWith(".part") ? entry.name.slice(0, -5) : entry.name
    if (!liveIds.has(baseId)) {
      rmSync(path.join(inboxDir, entry.name), { force: true })
      removed.push(entry.name)
    }
  }
  return removed
}

export function reclaimDeadIngestingReservations(
  store: Pick<IngestStore, "reclaimDeadIngestingReservations">,
  nowIso: string,
): Promise<number> {
  return store.reclaimDeadIngestingReservations(nowIso)
}

const FALLBACK_DENSITY: DensityProfile = {
  version: "placeholder-v1",
  placeholder: true,
  medianItemsPerPage: 1.0,
  p95ItemsPerPage: 3.0,
}

export function loadDensityProfile(densitiesFilePath?: string): DensityProfile {
  const target = densitiesFilePath ?? path.resolve(process.cwd(), "eval/densities/placeholder.json")
  if (!existsSync(/*turbopackIgnore: true*/ target)) return FALLBACK_DENSITY
  try {
    const raw = JSON.parse(readFileSync(/*turbopackIgnore: true*/ target, "utf8")) as Partial<DensityProfile>
    if (typeof raw.medianItemsPerPage === "number" && typeof raw.p95ItemsPerPage === "number" && typeof raw.version === "string") {
      return { version: raw.version, placeholder: raw.placeholder !== false, medianItemsPerPage: raw.medianItemsPerPage, p95ItemsPerPage: raw.p95ItemsPerPage }
    }
    return FALLBACK_DENSITY
  } catch {
    return FALLBACK_DENSITY
  }
}
