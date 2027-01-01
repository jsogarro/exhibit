import { existsSync } from "node:fs"
import * as path from "node:path"

import type Database from "better-sqlite3"

import { loadConfig } from "./config/load"
import type { AppConfig } from "./config/schema"
import { formatFirstRunPrivacyNotice } from "./domain/ai/privacy"
import { createSpeechService, speechCapabilities } from "./application/speech/service"
import type { ValidatedRuleTable } from "./domain/ai/rule-table"
import type { Clock } from "./domain/clock"
import type { DiskSpace } from "./domain/disk"
import type { Hasher, Id, IdGen } from "./domain/ids"
import { DEFAULT_MAX_FILES_PER_BATCH, DEFAULT_MIN_FREE_DISK_BYTES, type UploadCaps } from "./domain/ingest/caps"
import { DEFAULT_INGEST_PRICING, type IngestPricing, type PriceProvider } from "./domain/ingest/estimate"
import type { PreviousItemRef } from "./domain/matching/items"
import type {
  Actor, CatalogFiles, CatalogStore, CatalogTx, FirstStartResult, IdempotencyDoneInput, WorkspaceScope,
} from "./application/ports/catalog"
import type { BlobStore } from "./application/ports/blob"
import type { EmbedCache } from "./application/ports/embed-cache"
import type { Gateway, GatewayTransport, UsageMeter } from "./application/ports/gateway"
import type { JobQueue, JobState } from "./application/ports/jobs"
import type { LeaseStore } from "./application/ports/lease"
import type { PdfProcessor } from "./application/ports/pdf"
import type { SandboxRunner } from "./application/ports/sandbox"
import type { SearchIndex } from "./application/ports/search-index"
import type { SourceFolderScanner } from "./application/ports/source-folder"
import { createIndexService } from "./application/index/jobs"
import type { IndexService } from "./application/index/types"
import { createAssetsService, type AssetsService } from "./application/assets"
import { createDocumentsService, type DocumentsService } from "./application/deletion/documents"
import { createPurgeHookRegistry, type PurgeHookRegistry } from "./application/deletion/hooks"
import { createExportsPurgeHook } from "./application/deletion/hooks/exports"
import { createAsksPurgeHook } from "./application/deletion/hooks/asks"
import { createDashboardsPurgeHook } from "./application/deletion/hooks/dashboards"
import { createDashboardService, type DashboardService } from "./application/dashboards/generate"
import { createAskService, type AskService } from "./application/ask/service"
import { createChatService, type ChatService } from "./application/chat/capability"
import { createConversationService, type ConversationService } from "./application/chat/conversations"
import { canAccessJobInDb } from "./application/chat/job-access"
import { reconcileTerminalAskJobInDb } from "./application/chat/recovery"
import { loadAnswerSettings } from "./application/ask/model"
import type { AskStorage } from "./application/ask/store"
import { createDirectExportService, type DirectExportService } from "./application/exports/direct"
import { expireOldExports } from "./application/exports/retention"
import { createCollectionsService } from "./application/collections/service"
import { createCommentsService } from "./application/comments/service"
import { collectionPurgeHook } from "./application/deletion/hooks/collections"
import { createExportsService, type ExportsService } from "./application/exports/service"
import { createItemCitationService, type ItemCitationService } from "./application/items/citation"
import { createItemCropService, wrapAssetsWithCitationCrop } from "./application/items/crop"
import { createItemDataService, type ItemDataService } from "./application/items/data"
import { createItemPlotlyService, type ItemPlotlyService } from "./application/items/plotly"
import { runPurgeCompact, type PurgeCompactResult } from "./application/deletion/compact"
import { runDocumentPurge, type RunDocumentPurgeInput, type RunDocumentPurgeResult } from "./application/deletion/purge"
import { repairTombstonesFile } from "./application/deletion/replay"
import { restoreDocument, type RestoreDocumentOutcome } from "./application/deletion/restore"
import { trashDocument, type TrashDocumentResult } from "./application/deletion/trash"
import { createItemSourceService, type ItemSourceService } from "./application/items/source"
import { createPageSourceService, type PageSourceService } from "./application/items/page-source"
import { registerAssetVariantsPublishHook } from "./application/publish-hooks/asset-variants"
import { registerIndexPublishHooks, type PublishCrashHook } from "./application/publish-hooks/index-handoff"
import { registerRefuseTrashedHooks } from "./application/publish-hooks/refuse-trashed"
import { createHmacCursorSigner, ensureCursorSecret } from "./application/search/cursor-hmac"
import { createSearchService, type SearchService } from "./application/search/service"
import { createProjectionService, type ProjectionService } from "./application/projection/rebuild"
import {
  createPublishHookRegistry,
  createPublishService,
  type CorrectionRow,
  type FlipPublishedVersionInput,
  type FlipPublishedVersionResult,
  type ProjectionStore,
  type ProjectionTx,
  type ProjectionVersionTarget,
  type PublishHookRegistry,
  type PublishItemSnapshot,
  type PublishPageSnapshot,
  type PublishService,
  type PublishSnapshot,
  type PublishStore,
  type PublishTx,
} from "./application/publish"
import type { CanonicalPage, PageStatus } from "./domain/canonical/page.schema"
import type { VersionState } from "./domain/publish/state-machine"
import { LeaseLostError } from "./application/ports/lease"
import { createGateway } from "./application/ai/gateway"
import { createMemoryUsageStore, createUsageMeter } from "./application/usage/meter"
import { createUsageService, type UsageService } from "./application/usage/limits"
import { runBlobsGc, type BlobsGcResult } from "./application/blobs/gc"
import { approveDocumentVersion as approveDocumentVersionOp } from "./application/ingest/approval"
import {
  createVersionControlService,
  isRetryEligibleTarget,
  type VersionControlService,
  type VersionControlStore,
  type VersionControlTarget,
} from "./application/ingest/budget"
import type { StagedPageRecord, Stage1Deps, Stage1Store, VersionExtractContextRow } from "./application/ingest/extract-stage1"
import { createStage2Extractor } from "./application/extraction/stage2/extract-item"
import { loadStage2Prompts } from "./application/extraction/stage2/prompts"
import { createStage2Runner } from "./application/extraction/stage2/run"
import { hasExtractionSelection, loadExtractionSelection } from "./application/extraction/stage2/selection"
import { createPathVReader } from "./adapters/extraction-path-v"
import { createPopplerGridTableExtractor } from "./adapters/extraction-table-poppler-grid"
import { DEFAULT_ERROR_ABS_MIN_CHARTS } from "./domain/extraction/charts/provenance"
import {
  IngestError,
  type IngestService,
  loadDensityProfile,
  reclaimDeadIngestingReservations,
  sweepInboxOrphans,
} from "./application/ingest/inbox"
import {
  createStage1IngestJobsService,
  type SoakCrashHook,
  type Stage1IngestJobsService,
} from "./application/ingest/jobs"
import { refreshLiveRetrySearchIndex } from "./application/ingest/live-retry-index"
import { runPreflightJob as runPreflightJobOp } from "./application/ingest/preflight"
import {
  createItemReadService,
  type ItemReadService,
  type ItemResolveStore,
  type ResolvedItemVersion,
} from "./application/items/resolve"
import type { ExtractionArtifactRecord, ExtractionCacheStore } from "./application/extraction-cache"
import {
  createFolderSource as createFolderSourceOp,
  runSourceSyncJob as runSourceSyncJobOp,
  triggerSourceSync as triggerSourceSyncOp,
} from "./application/ingest/sources"
import {
  completeUploadSession,
  createUploadSession,
  runUploadGc as runUploadGcOp,
  uploadSessionContent,
} from "./application/ingest/uploads"
import {
  createMemoryIdempotencyStore, hashBytesEqual, type IdempotencyClaimInput, type IdempotencyClaimOutcome,
  type IdempotencyRow, type IdempotencyStore, TAKEOVER_AGE_MS, txIdempotencyStorage,
} from "./application/local/idempotency"
import { createJobReaderService, type JobCancelResult, type JobEventView, type JobService, toJobView } from "./application/local/jobs"
import { createLocalPrincipalService, type LocalPrincipalService, type Principal, type PrincipalView, toWorkspaceScope } from "./application/local/principal"
import { createSseHub, type SseHub } from "./application/local/sse-hub"
import { createTokenUrlWebStartHook, ensureLocalToken } from "./application/local/token"
import { runRetentionSweep, type RetentionSweepResult } from "./application/retention/sweep"
import { ensureFirstStart } from "./application/workspace/first-start"
import { createFsBlobStore, type FsBlobStore } from "./adapters/blob-fs"
import { createSqliteCatalogFiles } from "./adapters/catalog-sqlite/files"
import { prepareDataRoot, type PreparedDataRoot, type PrepareDataRootOptions } from "./adapters/catalog-sqlite/prepare"
import { mapJob, type RawJobRow } from "./adapters/catalog-sqlite/mappers"
import { createSqliteCatalogStore, type SqliteCatalogStore } from "./adapters/catalog-sqlite/store"
import type { CatalogRole, CatalogWriter } from "./adapters/catalog-sqlite/writer"
import { systemClock } from "./adapters/clock"
import { createFsDiskSpace } from "./adapters/disk"
import { nodeHasher } from "./adapters/hash"
import { createNodeIdGen } from "./adapters/idgen"
import { createMemoryJobQueue } from "./adapters/jobs-memory"
import { createPopplerPdfProcessor } from "./adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "./adapters/pdf-poppler/sandbox"
import {
  createLeaseCoordinator,
  createSqliteJobQueue, createSqliteLeaseStore, createSqliteScheduleStore, type ScheduleStore, type SqliteJobQueue,
} from "./adapters/queue-sqlite"
import { createFsSourceFolderScanner } from "./adapters/source-folder"
import { createSqliteIngestStore } from "./adapters/source-folder/sqlite-ingest-store"
import { createOpenRouterTransport } from "./adapters/gateway-openrouter/client"
import { createSqliteUsageStore } from "./adapters/gateway-openrouter/usage-sqlite"
import { resolveRuntimeRuleTable } from "./adapters/rule-table-fs/load"
import {
  createSqliteIndexCatalogStore,
  createSqliteSearchCatalogStore,
  LIVE_RETRY_SUPERSEDED_ORDINAL_BASE,
} from "./adapters/search-sqlite/catalog-stores"
import {
  createLazySqliteEmbedCache,
  createManagedSqliteIndexFactory,
  loadAliasesFromFs,
  loadStrengthCalibrationFromFs,
} from "./adapters/search-sqlite/managed"
import { txnGuard } from "./adapters/txn-guard"

export { txIdempotencyStorage }
export const CONTAINER_SYMBOL = Symbol.for("exhibit.container")
export const CONTAINER_COUNT_SYMBOL = Symbol.for("exhibit.containerCount")

export interface DeletionService {
  readonly trashDocument: (
    principal: Principal,
    documentId: Id<"doc">,
    opts: { readonly requestId: string; readonly purgeNow?: boolean },
  ) => Promise<TrashDocumentResult | null>
  readonly restoreDocument: (
    principal: Principal,
    documentId: Id<"doc">,
    opts: { readonly requestId: string },
  ) => Promise<RestoreDocumentOutcome>
  readonly purgeDocument: (input: RunDocumentPurgeInput) => Promise<RunDocumentPurgeResult>
  readonly runCompact: (opts: { readonly ownerId: string; readonly compactJobId: Id<"job"> }) => Promise<PurgeCompactResult>
  readonly repairTombstones: () => { readonly appended: number; readonly truncatedPartialLine: boolean; readonly total: number }
}

export interface Services {
  readonly speech?: ReturnType<typeof createSpeechService>
  readonly collections?: ReturnType<typeof createCollectionsService>
  readonly comments?: ReturnType<typeof createCommentsService>
  readonly asks?: AskService
  readonly chat?: ChatService
  readonly conversations?: ConversationService
  readonly dashboards?: DashboardService
  readonly firstStart: () => Promise<FirstStartResult>
  readonly retention: { readonly sweep: () => Promise<RetentionSweepResult> }
  readonly blobsGc: { readonly run: (ownerId: string) => Promise<BlobsGcResult> }
  readonly health: () => Promise<{ readonly ok: boolean; readonly schemaVersion: number; readonly corpusId: string }>
  readonly local: { readonly getPrincipalView: () => Promise<PrincipalView> }
  readonly jobs: JobService
  readonly ingest?: IngestService
  readonly publish?: PublishService
  readonly projection?: ProjectionService
  readonly items?: ItemReadService
  readonly itemData?: ItemDataService
  readonly itemPlotly?: ItemPlotlyService
  readonly itemCitation?: ItemCitationService
  readonly itemSource?: ItemSourceService
  readonly pageSource?: PageSourceService
  readonly assets?: AssetsService
  readonly directExport?: DirectExportService
  readonly exports?: ExportsService
  readonly documents?: DocumentsService
  readonly deletion?: DeletionService
  readonly versions?: VersionControlService
  readonly stage1?: Stage1IngestJobsService
  readonly index?: IndexService
  readonly search?: SearchService
  readonly usage?: UsageService
}

export interface ComposeOverrides {
  readonly clock?: Clock; readonly idGen?: IdGen; readonly disk?: DiskSpace; readonly hasher?: Hasher
  readonly catalog?: CatalogStore; readonly catalogFiles?: CatalogFiles; readonly jobs?: JobQueue; readonly role?: CatalogRole
  readonly blobs?: BlobStore; readonly leases?: LeaseStore; readonly schedules?: ScheduleStore
  readonly sandbox?: SandboxRunner; readonly pdf?: PdfProcessor; readonly sourceScanner?: SourceFolderScanner
  readonly getPrices?: PriceProvider
  readonly ruleTable?: ValidatedRuleTable; readonly gatewayTransport?: GatewayTransport; readonly gateway?: Gateway
  readonly onJobAttempt?: SoakCrashHook
  readonly searchIndex?: SearchIndex; readonly embedCache?: EmbedCache; readonly onPublishCrash?: PublishCrashHook
}

export type ShutdownHook = () => Promise<void> | void
export type WebStartHook = (info: { readonly url: string }) => Promise<void> | void

export interface AppContainer {
  readonly config: AppConfig; readonly clock: Clock; readonly catalog: CatalogStore; readonly services: Services
  readonly disk: DiskSpace; readonly hasher: Hasher; readonly catalogFiles: CatalogFiles; readonly jobs: JobQueue
  readonly blobs: BlobStore; readonly leases: LeaseStore; readonly sqliteJobs: SqliteJobQueue | null
  readonly schedules: ScheduleStore | null; readonly idGen: IdGen
  readonly localPrincipal: LocalPrincipalService; readonly getLocalToken: () => string; readonly idempotency: IdempotencyStore
  readonly sseHub: SseHub; readonly publishHooks: PublishHookRegistry; readonly purgeHooks: PurgeHookRegistry; readonly publish: PublishService; readonly projection: ProjectionService; readonly shutdownHooks: ShutdownHook[]; readonly webStartHooks: WebStartHook[]
  readonly ruleTable: ValidatedRuleTable; readonly usageMeter: UsageMeter; readonly gateway: Gateway
  readonly searchIndex: SearchIndex; readonly embedCache: EmbedCache
  readonly close: () => Promise<void>
}

export function prepareCorpusDataRoot(rootPath: string, options?: PrepareDataRootOptions): Promise<PreparedDataRoot> {
  return prepareDataRoot(rootPath, options)
}

export function createDataRootTools(): { readonly catalogFiles: CatalogFiles; readonly disk: DiskSpace } {
  return { catalogFiles: createSqliteCatalogFiles(), disk: createFsDiskSpace() }
}

function createNoopLeaseStore(): LeaseStore {
  return { acquire: () => Promise.resolve(null), renew: () => Promise.resolve(false), release: () => Promise.resolve() }
}

const unconfiguredBlobs: BlobStore = {
  put: () => Promise.reject(new Error("BlobStore not configured")),
  get: () => Promise.reject(new Error("BlobStore not configured")),
  exists: () => Promise.resolve(false),
  deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
}

interface RawIdemRow {
  readonly workspace_id: string; readonly principal_id: string; readonly key: string; readonly request_hash: Buffer
  readonly state: "running" | "done"; readonly status: number | null; readonly response_json: string | null
  readonly created_at: string; readonly expires_at: string
}

const getSqliteWriter = (catalog: CatalogStore): CatalogWriter | null =>
  "writer" in catalog && catalog.writer && typeof catalog.writer === "object"
    ? (catalog as SqliteCatalogStore).writer
    : null

const actorIdFor = (actor: Actor): string => {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

function resolveDoneConflict(db: Database.Database, existing: RawIdemRow, input: IdempotencyClaimInput): IdempotencyClaimOutcome {
  if (existing.expires_at <= input.nowIso) {
    const res = db.prepare(
      `update idempotency_key set request_hash = ?, state = 'running', status = null, response_json = null, created_at = ?, expires_at = ?
       where workspace_id = ? and principal_id = ? and key = ? and created_at = ? and state = 'done'`,
    ).run(Buffer.from(input.requestHash), input.nowIso, input.expiresAt, input.workspaceId, input.principalId, input.key, existing.created_at)
    return res.changes > 0 ? { kind: "claimed", claimedAt: input.nowIso, expiresAt: input.expiresAt } : { kind: "in_progress" }
  }
  if (!hashBytesEqual(new Uint8Array(existing.request_hash), input.requestHash)) {
    return { kind: "hash_mismatch" }
  }
  return { kind: "replay", status: existing.status ?? 200, responseJson: existing.response_json ?? "null" }
}

function claimIdempotencySqlite(db: Database.Database, input: IdempotencyClaimInput): IdempotencyClaimOutcome {
  const ins = db.prepare(
    `insert or ignore into idempotency_key (workspace_id, principal_id, key, request_hash, state, created_at, expires_at)
     values (?, ?, ?, ?, 'running', ?, ?)`,
  ).run(input.workspaceId, input.principalId, input.key, Buffer.from(input.requestHash), input.nowIso, input.expiresAt)
  if (ins.changes > 0) return { kind: "claimed", claimedAt: input.nowIso, expiresAt: input.expiresAt }

  const existing = db.prepare("select * from idempotency_key where workspace_id = ? and principal_id = ? and key = ?")
    .get(input.workspaceId, input.principalId, input.key) as RawIdemRow | undefined
  if (!existing) return { kind: "in_progress" }
  if (existing.state === "done") return resolveDoneConflict(db, existing, input)
  if (!hashBytesEqual(new Uint8Array(existing.request_hash), input.requestHash)) return { kind: "hash_mismatch" }

  const cutoffIso = new Date(Date.parse(input.nowIso) - (input.takeoverAgeMs ?? TAKEOVER_AGE_MS)).toISOString()
  const taken = db.prepare(
    `update idempotency_key set created_at = ?, expires_at = ?
     where workspace_id = ? and principal_id = ? and key = ? and state = 'running' and created_at = ? and created_at <= ?`,
  ).run(input.nowIso, input.expiresAt, input.workspaceId, input.principalId, input.key, existing.created_at, cutoffIso)
  return taken.changes > 0 ? { kind: "claimed", claimedAt: input.nowIso, expiresAt: input.expiresAt } : { kind: "in_progress" }
}

function createSqliteIdempotencyStore(writer: CatalogWriter): IdempotencyStore {
  return {
    claim: (input) => writer.write((db) => claimIdempotencySqlite(db, input)),
    release: (input) => writer.write((db) => {
      db.prepare("delete from idempotency_key where workspace_id = ? and principal_id = ? and key = ? and created_at = ?")
        .run(input.workspaceId, input.principalId, input.key, input.claimedAt)
    }),
    updateDone: (input) => writer.write((db) =>
      db.prepare(
        `update idempotency_key set state = 'done', status = ?, response_json = ?, expires_at = ?
         where workspace_id = ? and principal_id = ? and key = ? and created_at = ?`,
      ).run(input.status, input.responseJson, input.expiresAt, input.workspaceId, input.principalId, input.key, input.claimedAt).changes > 0,
    ),
    get: (workspaceId, principalId, key) => Promise.resolve(writer.readOnly((db): IdempotencyRow | null => {
      const r = db.prepare("select * from idempotency_key where workspace_id = ? and principal_id = ? and key = ?")
        .get(workspaceId, principalId, key) as RawIdemRow | undefined
      return r
        ? { workspaceId: r.workspace_id as Id<"ws">, principalId: r.principal_id, key: r.key, requestHash: new Uint8Array(r.request_hash), state: r.state, status: r.status, responseJson: r.response_json, createdAt: r.created_at, expiresAt: r.expires_at }
        : null
    })),
  }
}

function applyDoneInTx(db: Database.Database, scope: WorkspaceScope, nowIso: string): CatalogTx["idempotency"] {
  return {
    done(input: IdempotencyDoneInput) {
      if (input.claimedAt !== undefined) {
        return Promise.resolve(
          db.prepare(
            `update idempotency_key set state = 'done', status = ?, response_json = ?, expires_at = ?
             where workspace_id = ? and principal_id = ? and key = ? and created_at = ?`,
          ).run(input.status, input.responseJson, input.expiresAt, scope.workspaceId, input.principalId, input.key, input.claimedAt).changes > 0,
        )
      }
      return Promise.resolve(
        db.prepare(
          `insert into idempotency_key (workspace_id, principal_id, key, request_hash, state, status, response_json, created_at, expires_at)
           values (?, ?, ?, ?, 'done', ?, ?, ?, ?)
           on conflict (workspace_id, principal_id, key) do update set state = 'done', status = excluded.status, response_json = excluded.response_json, expires_at = excluded.expires_at`,
        ).run(scope.workspaceId, input.principalId, input.key, Buffer.from(input.requestHash), input.status, input.responseJson, nowIso, input.expiresAt).changes > 0,
      )
    },
  }
}

function cancelJobInDb(
  db: Database.Database,
  params: { readonly principal: Principal; readonly scope: WorkspaceScope; readonly id: Id<"job">; readonly nowIso: string; readonly idGen: IdGen },
): JobCancelResult {
  const { principal, scope, id, nowIso, idGen } = params
  const raw = db.prepare("select * from job where workspace_id = ? and id = ?").get(scope.workspaceId, id) as RawJobRow | undefined
  if (!raw || !canAccessJobInDb(db, { workspaceId: scope.workspaceId, principal, jobId: raw.id, jobType: raw.type, payloadJson: raw.payload_json })) {
    return { status: "not_found" }
  }
  if (raw.state === "succeeded" || raw.state === "failed" || raw.state === "dead") return { status: "conflict" }

  if (raw.state === "queued") {
    db.prepare("update job set state = 'canceled', cancel_requested_at = ?, finished_at = ?, updated_at = ? where workspace_id = ? and id = ?")
      .run(nowIso, nowIso, nowIso, scope.workspaceId, id)
    const nextEvt = db.prepare("select coalesce(max(seq), 0) + 1 as s from job_event where workspace_id = ? and job_id = ?").get(scope.workspaceId, id) as { s: number }
    db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, 'job.canceled', ?)")
      .run(scope.workspaceId, id, nextEvt.s, nowIso, JSON.stringify({ jobId: id }))
    if (raw.type === "ask.run") {
      reconcileTerminalAskJobInDb(db, {
        workspaceId: scope.workspaceId, jobId: id, terminalJobState: "canceled", nowIso,
        errorCode: "canceled_by_job", errorMessage: "Ask job canceled.",
      })
    }
  } else if (raw.state === "leased") {
    db.prepare("update job set cancel_requested_at = coalesce(cancel_requested_at, ?), updated_at = ? where workspace_id = ? and id = ?")
      .run(nowIso, nowIso, scope.workspaceId, id)
    if (raw.type === "ask.run") {
      reconcileTerminalAskJobInDb(db, {
        workspaceId: scope.workspaceId, jobId: id, terminalJobState: "canceled", nowIso,
        errorCode: "canceled_by_job", errorMessage: "Ask job canceled.",
      })
    }
  }

  const nextSeq = db.prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?").get(scope.workspaceId) as { s: number }
  db.prepare(
    `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
     values (?, ?, ?, ?, ?, ?, 'job.cancel', 'job', ?, 'ok', ?, ?)`,
  ).run(scope.workspaceId, nextSeq.s, idGen.next("aud"), nowIso, scope.actor.kind, actorIdFor(scope.actor), id, scope.requestId, JSON.stringify({ jobId: id }))

  const updated = db.prepare("select * from job where workspace_id = ? and id = ?").get(scope.workspaceId, id) as RawJobRow
  return { status: "canceled", job: toJobView(mapJob(updated)) }
}

function buildJobService(params: {
  readonly catalog: CatalogStore; readonly writer: CatalogWriter | null; readonly clock: Clock; readonly idGen: IdGen
}): JobService {
  const { catalog, writer, clock, idGen } = params
  const canAccessJob = writer
    ? (principal: Principal, job: { readonly workspaceId: Id<"ws">; readonly id: Id<"job">; readonly type: string; readonly payloadJson: string }) =>
        writer.readOnly((db) =>
          canAccessJobInDb(db, { workspaceId: job.workspaceId, principal, jobId: job.id, jobType: job.type, payloadJson: job.payloadJson }),
        )
    : undefined
  const readers = createJobReaderService({
    catalog,
    canAccessJob,
    readEvents: ({ principal, scope, id, afterSeq }) => {
      if (!writer) return Promise.resolve([])
      return Promise.resolve(writer.readOnly((db): readonly JobEventView[] | null => {
        const job = db.prepare("select id, type, payload_json from job where workspace_id = ? and id = ?").get(scope.workspaceId, id) as
          | { readonly id: string; readonly type: string; readonly payload_json: string }
          | undefined
        if (!job || !canAccessJobInDb(db, { workspaceId: scope.workspaceId, principal, jobId: job.id, jobType: job.type, payloadJson: job.payload_json })) {
          return null
        }
        const rows = db.prepare("select seq, at, stage, detail_json from job_event where workspace_id = ? and job_id = ? and seq > ? order by seq asc")
          .all(scope.workspaceId, id, afterSeq) as { seq: number; at: string; stage: string; detail_json: string }[]
        return rows.map((r) => ({ seq: r.seq, at: r.at, stage: r.stage, detailJson: r.detail_json }))
      }))
    },
  })
  return {
    ...readers,
    async cancel(principal: Principal, id: Id<"job">, ctx: { readonly requestId: string }): Promise<JobCancelResult> {
      const scope = toWorkspaceScope(principal, ctx.requestId)
      const nowIso = clock.now().toISOString()
      if (!writer) {
        const existing = await catalog.read.jobs.get(scope, id)
        if (!existing) return { status: "not_found" }
        if (existing.state === "succeeded" || existing.state === "failed" || existing.state === "dead") return { status: "conflict" }
        return { status: "canceled", job: toJobView({ ...existing, state: "canceled", cancelRequestedAt: nowIso }) }
      }
      const idemHook = txIdempotencyStorage.getStore()
      return writer.unitOfWork(async (db) => {
        const result = cancelJobInDb(db, { principal, scope, id, nowIso, idGen })
        if (result.status === "canceled" && result.job && idemHook) {
          await idemHook.applyInTx({ idempotency: applyDoneInTx(db, scope, nowIso) } as CatalogTx, 200, result.job)
        }
        return result
      })
    },
  }
}

function cellSourceForMethod(method: string | undefined): "text_layer" | "vision" | "ocr" | "manual" {
  if (method === "text_layer") return "text_layer"
  if (method === "human") return "manual"
  return "vision"
}

function upsertSeriesObservationsInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly series: NonNullable<CanonicalPage["items"][number]["chart"]>["series"][number]
}): void {
  const { db, workspaceId, series: ser } = params
  for (let xOrd = 0; xOrd < ser.observations.length; xOrd += 1) {
    const obs = ser.observations[xOrd]
    const xLabel = obs.x.label ?? String(obs.x.value)
    const xTime = obs.x.kind === "time" ? String(obs.x.value) : null
    const xNum = obs.x.kind === "number" ? Number(obs.x.value) : null
    db.prepare(
      `insert into observation (
         workspace_id, series_id, x_ord, x_label, x_time, x_num, y_num, y_text, y_low, y_high,
         status, error_abs, error_basis, text_layer, call_id, method, src_x, src_y
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (workspace_id, series_id, x_ord) do update set
         x_label = excluded.x_label, x_time = excluded.x_time, x_num = excluded.x_num,
         y_num = excluded.y_num, y_text = excluded.y_text, y_low = excluded.y_low, y_high = excluded.y_high,
         status = excluded.status, error_abs = excluded.error_abs, error_basis = excluded.error_basis,
         text_layer = excluded.text_layer, call_id = excluded.call_id, method = excluded.method,
         src_x = excluded.src_x, src_y = excluded.src_y`,
    ).run(
      workspaceId, ser.id, xOrd, xLabel, xTime, xNum, obs.y, obs.yText ?? null, obs.yLow ?? null, obs.yHigh ?? null,
      obs.status, obs.error_abs ?? null, obs.error_basis ?? null, obs.textLayer ?? null,
      obs.prov?.callId ?? null, obs.prov?.method ?? null, obs.bbox?.x ?? null, obs.bbox?.y ?? null,
    )
  }
}

function upsertChartInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly itemVersionId: Id<"itv">
  readonly chart: NonNullable<CanonicalPage["items"][number]["chart"]>
}): void {
  const { db, workspaceId, itemVersionId, chart } = params
  db.prepare(
    `insert into chart (workspace_id, item_version_id, chart_type, panel_count, stacking, x_kind, extraction_method, precision_note)
     values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (workspace_id, item_version_id) do update set
       chart_type = excluded.chart_type, panel_count = excluded.panel_count, stacking = excluded.stacking,
       x_kind = excluded.x_kind, extraction_method = excluded.extraction_method, precision_note = excluded.precision_note`,
  ).run(workspaceId, itemVersionId, chart.chartType, chart.panelCount, chart.stacking ?? null, chart.xKind ?? null, chart.extractionMethod, chart.precisionNote ?? null)

  for (const axis of chart.axes) {
    db.prepare(
      `insert into chart_axis (workspace_id, item_version_id, axis_id, role, panel, label, unit, scale, min_value, max_value)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (workspace_id, item_version_id, axis_id) do update set
         role = excluded.role, panel = excluded.panel, label = excluded.label, unit = excluded.unit,
         scale = excluded.scale, min_value = excluded.min_value, max_value = excluded.max_value`,
    ).run(workspaceId, itemVersionId, axis.id, axis.role, axis.panel, axis.label, axis.unit?.symbol ?? null, axis.scale, axis.min ?? null, axis.max ?? null)
  }

  for (const ser of chart.series) {
    db.prepare(
      `insert into series (workspace_id, id, item_version_id, ordinal, name, legend_label, axis_id, panel, mark, stack_group, unit)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (workspace_id, id) do update set
         ordinal = excluded.ordinal, name = excluded.name, legend_label = excluded.legend_label,
         axis_id = excluded.axis_id, panel = excluded.panel, mark = excluded.mark,
         stack_group = excluded.stack_group, unit = excluded.unit`,
    ).run(workspaceId, ser.id, itemVersionId, ser.ordinal, ser.name, ser.legendLabel ?? null, ser.axisId, ser.panel, ser.mark, ser.stackGroup ?? null, ser.unit?.symbol ?? null)
    upsertSeriesObservationsInDb({ db, workspaceId, series: ser })
  }
}

function upsertTableInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly itemVersionId: Id<"itv">
  readonly table: NonNullable<CanonicalPage["items"][number]["table"]>
}): void {
  const { db, workspaceId, itemVersionId, table } = params
  db.prepare(
    `insert into data_table (workspace_id, item_version_id, n_rows, n_cols, header_rows, header_cols, unit_note, extraction_method)
     values (?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (workspace_id, item_version_id) do update set
       n_rows = excluded.n_rows, n_cols = excluded.n_cols, header_rows = excluded.header_rows,
       header_cols = excluded.header_cols, unit_note = excluded.unit_note, extraction_method = excluded.extraction_method`,
  ).run(workspaceId, itemVersionId, table.nRows, table.nCols, table.headerRows, table.headerCols, table.unitNote ?? null, table.extractionMethod)

  for (const cell of table.cells) {
    db.prepare(
      `insert into table_cell (
         workspace_id, item_version_id, r, c, rowspan, colspan, is_header, is_total, is_estimate_in_source,
         text, num, sign, unit, scale, negative, period_label, footnotes_json, row_path_json, col_path_json,
         row_header_ids_json, col_header_ids_json, text_layer, call_id, bbox_x, bbox_y, bbox_w, bbox_h, status, source
       ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (workspace_id, item_version_id, r, c) do update set
         rowspan = excluded.rowspan, colspan = excluded.colspan, is_header = excluded.is_header,
         is_total = excluded.is_total, is_estimate_in_source = excluded.is_estimate_in_source,
         text = excluded.text, num = excluded.num, sign = excluded.sign, unit = excluded.unit,
         scale = excluded.scale, negative = excluded.negative, period_label = excluded.period_label,
         footnotes_json = excluded.footnotes_json, row_path_json = excluded.row_path_json, col_path_json = excluded.col_path_json,
         row_header_ids_json = excluded.row_header_ids_json, col_header_ids_json = excluded.col_header_ids_json,
         text_layer = excluded.text_layer, call_id = excluded.call_id,
         bbox_x = excluded.bbox_x, bbox_y = excluded.bbox_y, bbox_w = excluded.bbox_w, bbox_h = excluded.bbox_h,
         status = excluded.status, source = excluded.source`,
    ).run(
      workspaceId, itemVersionId, cell.row, cell.col, cell.rowSpan, cell.colSpan,
      cell.isHeader ? 1 : 0, cell.isTotal ? 1 : 0, cell.isEstimateInSource ? 1 : 0,
      cell.text, cell.value, cell.sign, cell.unit?.symbol ?? null, cell.unit?.scale ?? null,
      cell.sign === "neg" ? 1 : 0, cell.period?.label ?? null, JSON.stringify(cell.footnoteRefs),
      JSON.stringify(cell.rowHeaderIds), JSON.stringify(cell.colHeaderIds),
      JSON.stringify(cell.rowHeaderIds), JSON.stringify(cell.colHeaderIds),
      cell.textLayer ?? null, cell.prov?.callId ?? null,
      cell.bbox?.x ?? null, cell.bbox?.y ?? null, cell.bbox?.w ?? null, cell.bbox?.h ?? null,
      cell.status ?? "labelled", cellSourceForMethod(cell.prov?.method),
    )
  }
}

function upsertPageItemInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly nowIso: string
  readonly page: CanonicalPage; readonly item: CanonicalPage["items"][number]; readonly itemStatus: "staged" | "live" | "superseded"
}): void {
  const { db, workspaceId, nowIso, page, item, itemStatus } = params
  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?) on conflict (workspace_id, id) do update set kind = excluded.kind")
    .run(workspaceId, item.itemId, page.documentId, item.kind, nowIso)
  db.prepare(
    `insert into item_version (
       workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
       title, title_printed, caption, figure_label, parent_figure_title, panel_label,
       summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, crop_is_page_fallback,
       search_text, flags_json, extraction_method, extraction_status, confidence,
       provenance_badge, injection_suspect, status, created_at
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (workspace_id, id) do update set
       page_no = excluded.page_no, ordinal = excluded.ordinal, kind = excluded.kind,
       title = excluded.title, title_printed = excluded.title_printed, caption = excluded.caption,
       figure_label = excluded.figure_label, parent_figure_title = excluded.parent_figure_title,
       panel_label = excluded.panel_label, summary = excluded.summary,
       bbox_x = excluded.bbox_x, bbox_y = excluded.bbox_y, bbox_w = excluded.bbox_w, bbox_h = excluded.bbox_h,
       crop_sha256 = excluded.crop_sha256, crop_is_page_fallback = excluded.crop_is_page_fallback,
       search_text = excluded.search_text, flags_json = excluded.flags_json,
       extraction_method = excluded.extraction_method, extraction_status = excluded.extraction_status,
       confidence = excluded.confidence, provenance_badge = excluded.provenance_badge,
       injection_suspect = excluded.injection_suspect, status = excluded.status`,
  ).run(
    workspaceId, item.itemVersionId, item.itemId, page.documentVersionId, item.pageNo, item.ordinal, item.kind,
    item.title, item.titlePrinted ? 1 : 0, item.caption ?? null, item.figureLabel ?? null,
    item.parentFigureTitle ?? null, item.panelLabel ?? null, item.summary,
    item.bbox.x, item.bbox.y, item.bbox.w, item.bbox.h, item.cropSha256 ?? null,
    item.cropIsPageFallback ? 1 : 0, item.searchText, JSON.stringify({ warnings: item.warnings }),
    item.extractionMethod, item.extractionStatus, item.confidence ?? null,
    item.provenanceBadge ?? null, item.injectionSuspect ? 1 : 0, itemStatus, nowIso,
  )
  if (item.kind === "chart" && item.chart) upsertChartInDb({ db, workspaceId, itemVersionId: item.itemVersionId, chart: item.chart })
  if (item.kind === "table" && item.table) upsertTableInDb({ db, workspaceId, itemVersionId: item.itemVersionId, table: item.table })
}

const VALID_ARTIFACT_STATUSES = new Set<PageStatus>(["ok", "blank", "partial", "refused"])

function upsertCanonicalPageInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly nowIso: string
  readonly page: CanonicalPage; readonly blobSha256: string; readonly artifactId: Id<"art"> | null; readonly itemStatus: "staged" | "live" | "superseded"
}): void {
  const { db, workspaceId, nowIso, page, blobSha256, artifactId, itemStatus } = params
  const effectiveArtifactId = artifactId && VALID_ARTIFACT_STATUSES.has(page.status) ? artifactId : null
  if (effectiveArtifactId) {
    db.prepare(
      `insert into extraction_artifact (
         workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at
       ) values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (workspace_id, id) do update set
         extractor_fingerprint = excluded.extractor_fingerprint, render_sha256 = excluded.render_sha256,
         schema_version = excluded.schema_version, blob_sha256 = excluded.blob_sha256, status = excluded.status`,
    ).run(workspaceId, effectiveArtifactId, page.extractorFingerprint, page.renderSha256 ?? blobSha256, page.schemaVersion, blobSha256, page.status, nowIso)
  }
  db.prepare(
    `insert into page (
       workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text,
       text_sha256, image_sha256, render_sha256, status, failure_reason, items_dropped, warnings_json, artifact_id
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (workspace_id, document_version_id, page_no) do update set
       width_pt = excluded.width_pt, height_pt = excluded.height_pt, rotation = excluded.rotation,
       has_text = excluded.has_text, text_sha256 = excluded.text_sha256, image_sha256 = excluded.image_sha256,
       render_sha256 = excluded.render_sha256, status = excluded.status, failure_reason = excluded.failure_reason,
       items_dropped = excluded.items_dropped, warnings_json = excluded.warnings_json,
       artifact_id = coalesce(excluded.artifact_id, page.artifact_id)`,
  ).run(
    workspaceId, page.documentVersionId, page.pageNo, page.widthPt ?? null, page.heightPt ?? null, page.rotation,
    page.hasText ? 1 : 0, page.textSha256 ?? null, page.imageSha256 ?? null, page.renderSha256 ?? null,
    page.status, page.failureReason ?? null, page.itemsDropped, JSON.stringify(page.warnings), effectiveArtifactId,
  )
  for (const item of page.items) {
    upsertPageItemInDb({ db, workspaceId, nowIso, page, item, itemStatus })
  }
}

function readPublishPreviousData(db: Database.Database, workspaceId: Id<"ws">, previousVersionId: Id<"dv"> | null): {
  readonly previousPages: readonly { readonly pageNo: number; readonly status: PageStatus }[]
  readonly previousLiveItems: readonly PublishItemSnapshot[]
} {
  if (!previousVersionId) return { previousPages: [], previousLiveItems: [] }
  const previousPages = (db.prepare("select page_no, status from page where workspace_id = ? and document_version_id = ? order by page_no asc")
    .all(workspaceId, previousVersionId) as { page_no: number; status: PageStatus }[])
    .map((p) => ({ pageNo: p.page_no, status: p.status }))
  const previousLiveItems = (db.prepare("select id, item_id, kind, page_no, ordinal, title from item_version where workspace_id = ? and document_version_id = ? and status = 'live'")
    .all(workspaceId, previousVersionId) as { id: Id<"itv">; item_id: Id<"itm">; kind: "chart" | "table"; page_no: number; ordinal: number; title: string }[])
    .map((i): PublishItemSnapshot => ({ itemVersionId: i.id, itemId: i.item_id, kind: i.kind, pageNo: i.page_no, ordinal: i.ordinal, title: i.title }))
  return { previousPages, previousLiveItems }
}

function loadPublishSnapshotInDb(db: Database.Database, workspaceId: Id<"ws">, documentVersionId: Id<"dv">): PublishSnapshot | null {
  const row = db.prepare(
    `select dv.id, dv.document_id, dv.version_no, dv.state, dv.manifest_sha256, dv.publish_blockers_json,
            dv.extractor_fingerprint, d.published_version_id, d.deleted_at, w.settings_json
     from document_version dv
     join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
     join workspace w on w.id = dv.workspace_id
     where dv.workspace_id = ? and dv.id = ?`,
  ).get(workspaceId, documentVersionId) as {
    id: Id<"dv">; document_id: Id<"doc">; version_no: number; state: VersionState
    manifest_sha256: string | null; publish_blockers_json: string | null; extractor_fingerprint: string | null
    published_version_id: Id<"dv"> | null; deleted_at: string | null; settings_json: string
  } | undefined
  if (!row) return null

  const pages = (db.prepare(
    `select p.page_no, p.status, p.artifact_id, a.blob_sha256 from page p
     left join extraction_artifact a on a.workspace_id = p.workspace_id and a.id = p.artifact_id
     where p.workspace_id = ? and p.document_version_id = ? order by p.page_no asc`,
  ).all(workspaceId, documentVersionId) as { page_no: number; status: PageStatus; artifact_id: Id<"art"> | null; blob_sha256: string | null }[])
    .map((p): PublishPageSnapshot => ({ pageNo: p.page_no, status: p.status, artifactId: p.artifact_id, blobSha256: p.blob_sha256 }))

  const stagedItems = (db.prepare(
    "select id, item_id, kind, page_no, ordinal, title from item_version where workspace_id = ? and document_version_id = ? and (status <> 'superseded' or ordinal <= ?) order by page_no asc, ordinal asc",
  ).all(workspaceId, documentVersionId, LIVE_RETRY_SUPERSEDED_ORDINAL_BASE) as { id: Id<"itv">; item_id: Id<"itm">; kind: "chart" | "table"; page_no: number; ordinal: number; title: string }[])
    .map((i): PublishItemSnapshot => ({ itemVersionId: i.id, itemId: i.item_id, kind: i.kind, pageNo: i.page_no, ordinal: i.ordinal, title: i.title }))

  const previousVersionId = row.published_version_id && row.published_version_id !== documentVersionId ? row.published_version_id : null
  const { previousPages, previousLiveItems } = readPublishPreviousData(db, workspaceId, previousVersionId)
  const idxRow = db.prepare(
    "select keyword_state, vector_state from index_state where workspace_id = ? and document_version_id = ? order by generation desc limit 1",
  ).get(workspaceId, documentVersionId) as { keyword_state: "pending" | "ready" | "failed"; vector_state: "pending" | "ready" | "failed" | "disabled" } | undefined

  return {
    documentId: row.document_id, documentDeletedAt: row.deleted_at, publishedVersionId: row.published_version_id,
    workspaceSettingsJson: row.settings_json,
    version: { id: row.id, versionNo: row.version_no, state: row.state, manifestSha256: row.manifest_sha256, publishBlockersJson: row.publish_blockers_json, extractorFingerprint: row.extractor_fingerprint },
    pages, stagedItems, previousVersionId, previousPages, previousLiveItems,
    indexState: idxRow ? { keywordState: idxRow.keyword_state, vectorState: idxRow.vector_state } : null,
  }
}

function updateRetirementsAndStatsInDb(params: {
  readonly db: Database.Database; readonly workspaceId: Id<"ws">; readonly input: FlipPublishedVersionInput
  readonly oldItems: readonly { readonly item_id: Id<"itm">; readonly kind: "chart" | "table" }[]
  readonly newItems: readonly { readonly item_id: Id<"itm">; readonly kind: "chart" | "table" }[]
}): readonly Id<"itm">[] {
  const { db, workspaceId, input, oldItems, newItems } = params
  const newItemIds = new Set(newItems.map((i) => i.item_id))
  const retiredItemIds: Id<"itm">[] = []
  for (const old of oldItems) {
    if (!newItemIds.has(old.item_id)) {
      db.prepare("update item set retired_at = ?, retired_in_version_id = ? where workspace_id = ? and id = ? and retired_at is null")
        .run(input.publishedAt, input.newVersionId, workspaceId, old.item_id)
      retiredItemIds.push(old.item_id)
    }
  }
  for (const itemId of newItemIds) {
    db.prepare("update item set retired_at = null, retired_in_version_id = null where workspace_id = ? and id = ? and retired_at is not null")
      .run(workspaceId, itemId)
  }
  const docDelta = input.previousVersionId ? 0 : 1
  const chartDelta = newItems.filter((i) => i.kind === "chart").length - oldItems.filter((i) => i.kind === "chart").length
  const tableDelta = newItems.filter((i) => i.kind === "table").length - oldItems.filter((i) => i.kind === "table").length
  db.prepare("update corpus_stats set documents = documents + ?, charts = charts + ?, tables = tables + ?, updated_at = ? where workspace_id = ?")
    .run(docDelta, chartDelta, tableDelta, input.publishedAt, workspaceId)
  return retiredItemIds
}

function flipPublishedVersionInDb(
  db: Database.Database,
  workspaceId: Id<"ws">,
  input: FlipPublishedVersionInput,
): FlipPublishedVersionResult {
  const oldItems = input.previousVersionId
    ? (db.prepare("select item_id, kind from item_version where workspace_id = ? and document_version_id = ? and status = 'live'")
        .all(workspaceId, input.previousVersionId) as { item_id: Id<"itm">; kind: "chart" | "table" }[])
    : []
  if (input.previousVersionId) {
    db.prepare("update document_version set state = 'superseded', superseded_at = ? where workspace_id = ? and id = ?").run(input.publishedAt, workspaceId, input.previousVersionId)
    db.prepare("update item_version set status = 'superseded' where workspace_id = ? and document_version_id = ? and status = 'live'").run(workspaceId, input.previousVersionId)
  }
  const nextSeq = (db.prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?").get(workspaceId) as { s: number }).s
  const newItems = db.prepare(
    "select item_id, kind from item_version where workspace_id = ? and document_version_id = ? and (status <> 'superseded' or ordinal <= ?)",
  )
    .all(workspaceId, input.newVersionId, LIVE_RETRY_SUPERSEDED_ORDINAL_BASE) as { item_id: Id<"itm">; kind: "chart" | "table" }[]

  db.prepare("update document_version set state = 'published', publish_seq = ?, publish_blockers_json = null, warnings_json = ?, published_at = ? where workspace_id = ? and id = ?")
    .run(nextSeq, input.warningsJson, input.publishedAt, workspaceId, input.newVersionId)
  db.prepare("update item_version set status = 'live' where workspace_id = ? and document_version_id = ? and (status <> 'superseded' or ordinal <= ?)")
    .run(workspaceId, input.newVersionId, LIVE_RETRY_SUPERSEDED_ORDINAL_BASE)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(input.newVersionId, workspaceId, input.documentId)

  const retiredItemIds = updateRetirementsAndStatsInDb({ db, workspaceId, input, oldItems, newItems })
  return { publishSeq: nextSeq, retiredItemIds }
}

function buildPublishTxJobsAndAudit(params: {
  readonly db: Database.Database; readonly scope: WorkspaceScope; readonly nowIso: string; readonly idGen: IdGen
}): Pick<PublishTx, "jobs" | "audit"> {
  const { db, scope, nowIso, idGen } = params
  return {
    jobs: {
      enqueue(input) {
        const res = db.prepare(
          `insert or ignore into job (
             workspace_id, id, type, state, priority, run_after, max_attempts,
             idempotency_key, payload_json, parent_job_id, budget_micros, actor_json, progress_json, created_at, updated_at
           ) values (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          scope.workspaceId, idGen.next("job"), input.type, input.priority ?? 0, input.runAfter ?? nowIso,
          input.maxAttempts ?? 5, input.idempotencyKey, input.payloadJson, input.parentJobId ?? null,
          input.budgetMicros ?? null, input.actorJson ?? null, input.progressJson ?? null, nowIso, nowIso,
        )
        const row = db.prepare("select * from job where workspace_id = ? and type = ? and idempotency_key = ?")
          .get(scope.workspaceId, input.type, input.idempotencyKey) as RawJobRow
        return Promise.resolve({ job: mapJob(row), created: res.changes > 0 })
      },
    },
    audit: {
      append(event) {
        const nextSeq = (db.prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?").get(scope.workspaceId) as { s: number }).s
        db.prepare(
          `insert into audit_event (
             workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json
           ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          scope.workspaceId, nextSeq, idGen.next("aud"), nowIso, scope.actor.kind, actorIdFor(scope.actor),
          event.action, event.targetType ?? null, event.targetId ?? null, event.outcome ?? "ok", scope.requestId, event.detailsJson ?? "{}",
        )
        return Promise.resolve()
      },
    },
  }
}

function buildPublishTxInDb(params: {
  readonly db: Database.Database; readonly scope: WorkspaceScope; readonly nowIso: string; readonly idGen: IdGen
}): PublishTx {
  const { db, scope, nowIso, idGen } = params
  return {
    checkLeaseEpoch(name, expectedEpoch) {
      const row = db.prepare("select epoch from lease where name = ?").get(name) as { epoch: number } | undefined
      return row?.epoch === expectedEpoch ? Promise.resolve() : Promise.reject(new LeaseLostError(name, expectedEpoch))
    },
    loadPublishSnapshot: (dvId) => Promise.resolve(loadPublishSnapshotInDb(db, scope.workspaceId, dvId)),
    recordPublishBlockers(dvId, blockersJson, warningsJson) {
      db.prepare("update document_version set publish_blockers_json = ?, warnings_json = ? where workspace_id = ? and id = ?")
        .run(blockersJson, warningsJson, scope.workspaceId, dvId)
      return Promise.resolve()
    },
    flipPublishedVersion: (input) => Promise.resolve(flipPublishedVersionInDb(db, scope.workspaceId, input)),
    upsertStagedCanonicalPage(input) {
      upsertCanonicalPageInDb({ db, workspaceId: scope.workspaceId, nowIso, ...input })
      return Promise.resolve()
    },
    finalizeManifestInTx({ manifest, manifestSha256, nextState, atIso }) {
      for (const p of manifest.pages) {
        if (!p.pageBlobSha256) {
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, ?, ?) on conflict (workspace_id, document_version_id, page_no) do update set status = excluded.status")
            .run(scope.workspaceId, manifest.documentVersionId, p.pageNo, p.status)
        }
      }
      db.prepare("update document_version set manifest_sha256 = ?, page_count = ?, extractor_fingerprint = ?, state = ?, staged_at = case when ? = 'staged' then ? else staged_at end where workspace_id = ? and id = ?")
        .run(manifestSha256, manifest.pageCount, manifest.extractorFingerprint, nextState, nextState, atIso, scope.workspaceId, manifest.documentVersionId)
      return Promise.resolve()
    },
    ...buildPublishTxJobsAndAudit({ db, scope, nowIso, idGen }),
  }
}

function createSqlitePublishStore(params: { readonly writer: CatalogWriter; readonly clock: Clock; readonly idGen: IdGen }): PublishStore {
  const { writer, clock, idGen } = params
  return {
    readPublishSnapshot: (scope, documentVersionId) =>
      Promise.resolve(writer.readOnly((db) => loadPublishSnapshotInDb(db, scope.workspaceId, documentVersionId))),
    unitOfWork: <T>(scope: WorkspaceScope, fn: (tx: PublishTx) => Promise<T>): Promise<T> =>
      writer.unitOfWork((db) => fn(buildPublishTxInDb({ db, scope, nowIso: clock.now().toISOString(), idGen }))),
  }
}

function pickOptionalString(patch: Readonly<Record<string, unknown>>, key: string, fallback: string | null): string | null {
  const val = patch[key]
  if (val === null || typeof val === "string") return val
  return fallback
}

function pickOptionalNumber(patch: Readonly<Record<string, unknown>>, key: string, fallback: number | null): number | null {
  const val = patch[key]
  if (val === null || typeof val === "number") return val
  return fallback
}

function pickAliasedNumber(params: {
  readonly patch: Readonly<Record<string, unknown>>; readonly primary: string; readonly alias: string; readonly fallback: number | null
}): number | null {
  const { patch, primary, alias, fallback } = params
  if (primary in patch) return pickOptionalNumber(patch, primary, fallback)
  if (alias in patch) return pickOptionalNumber(patch, alias, fallback)
  return fallback
}

function applyCellCorrectionInDb(
  db: Database.Database,
  workspaceId: Id<"ws">,
  params: { readonly itemVersionId: Id<"itv">; readonly row: number; readonly col: number; readonly patch: Readonly<Record<string, unknown>> },
): boolean {
  const existing = db.prepare(
    "select text, num, sign, unit, scale, period_label, status from table_cell where workspace_id = ? and item_version_id = ? and r = ? and c = ?",
  ).get(workspaceId, params.itemVersionId, params.row, params.col) as {
    text: string; num: number | null; sign: string | null; unit: string | null
    scale: number | null; period_label: string | null; status: string
  } | undefined
  if (!existing) return false
  const p = params.patch
  const text = typeof p.text === "string" ? p.text : existing.text
  const numVal = pickAliasedNumber({ patch: p, primary: "num", alias: "value", fallback: existing.num })
  const status = typeof p.status === "string" ? p.status : existing.status
  return db.prepare(
    `update table_cell set text = ?, num = ?, sign = ?, unit = ?, scale = ?, period_label = ?, status = ?, source = 'manual'
     where workspace_id = ? and item_version_id = ? and r = ? and c = ?`,
  ).run(
    text, numVal, pickOptionalString(p, "sign", existing.sign), pickOptionalString(p, "unit", existing.unit),
    pickOptionalNumber(p, "scale", existing.scale), pickOptionalString(p, "period_label", existing.period_label),
    status, workspaceId, params.itemVersionId, params.row, params.col,
  ).changes > 0
}

function applyObservationCorrectionInDb(
  db: Database.Database,
  workspaceId: Id<"ws">,
  params: { readonly seriesId: Id<"ser">; readonly xOrd: number; readonly patch: Readonly<Record<string, unknown>> },
): boolean {
  const existing = db.prepare(
    "select y_num, y_text, y_low, y_high, status, error_abs, error_basis from observation where workspace_id = ? and series_id = ? and x_ord = ?",
  ).get(workspaceId, params.seriesId, params.xOrd) as {
    y_num: number | null; y_text: string | null; y_low: number | null; y_high: number | null
    status: string; error_abs: number | null; error_basis: string | null
  } | undefined
  if (!existing) return false
  const p = params.patch
  const yNum = pickAliasedNumber({ patch: p, primary: "y_num", alias: "y", fallback: existing.y_num })
  const status = typeof p.status === "string" ? p.status : existing.status
  return db.prepare(
    `update observation set y_num = ?, y_text = ?, y_low = ?, y_high = ?, status = ?, error_abs = ?, error_basis = ?, method = 'human'
     where workspace_id = ? and series_id = ? and x_ord = ?`,
  ).run(
    yNum, pickOptionalString(p, "y_text", existing.y_text), pickOptionalNumber(p, "y_low", existing.y_low),
    pickOptionalNumber(p, "y_high", existing.y_high), status, pickOptionalNumber(p, "error_abs", existing.error_abs),
    pickOptionalString(p, "error_basis", existing.error_basis), workspaceId, params.seriesId, params.xOrd,
  ).changes > 0
}

const ITEM_FIELD_COLUMNS: Readonly<Record<string, string>> = {
  title: "title", caption: "caption", summary: "summary",
  figure_label: "figure_label", parent_figure_title: "parent_figure_title", panel_label: "panel_label",
}

function reconcileCorpusStatsInDb(db: Database.Database, workspaceId: Id<"ws">, atIso: string): void {
  const docs = (db.prepare("select count(*) as n from document where workspace_id = ? and published_version_id is not null and deleted_at is null").get(workspaceId) as { n: number }).n
  const charts = (db.prepare("select count(*) as n from item_version iv join document d on d.workspace_id = iv.workspace_id and d.published_version_id = iv.document_version_id where iv.workspace_id = ? and iv.status = 'live' and iv.kind = 'chart' and d.deleted_at is null").get(workspaceId) as { n: number }).n
  const tables = (db.prepare("select count(*) as n from item_version iv join document d on d.workspace_id = iv.workspace_id and d.published_version_id = iv.document_version_id where iv.workspace_id = ? and iv.status = 'live' and iv.kind = 'table' and d.deleted_at is null").get(workspaceId) as { n: number }).n
  db.prepare("update corpus_stats set documents = ?, charts = ?, tables = ?, updated_at = ? where workspace_id = ?").run(docs, charts, tables, atIso, workspaceId)
}

function buildProjectionTxInDb(db: Database.Database, workspaceId: Id<"ws">, nowIso: string): ProjectionTx {
  return {
    upsertCanonicalPageInPlace(input) {
      upsertCanonicalPageInDb({ db, workspaceId, nowIso, ...input })
      return Promise.resolve()
    },
    linkTableContinuations(pages) {
      for (const page of pages) {
        for (const item of page.items) {
          if (item.table?.continuesFrom) {
            db.prepare("update item_version set continues_from_id = ? where workspace_id = ? and id = ?")
              .run(item.table.continuesFrom, workspaceId, item.itemVersionId)
          }
        }
      }
      return Promise.resolve()
    },
    listActiveCorrections(documentVersionId) {
      const rows = db.prepare(
        `select c.id, c.item_version_id, c.target_type, c.target_key, c.new_value_json
         from correction c join item_version iv on iv.workspace_id = c.workspace_id and iv.id = c.item_version_id
         where c.workspace_id = ? and iv.document_version_id = ? and c.status = 'active' order by c.created_at asc, c.id asc`,
      ).all(workspaceId, documentVersionId) as { id: Id<"cor">; item_version_id: Id<"itv">; target_type: CorrectionRow["targetType"]; target_key: string; new_value_json: string }[]
      return Promise.resolve(rows.map((r) => ({ id: r.id, itemVersionId: r.item_version_id, targetType: r.target_type, targetKey: r.target_key, newValueJson: r.new_value_json })))
    },
    applyCellCorrection: (p) => Promise.resolve(applyCellCorrectionInDb(db, workspaceId, p)),
    applyObservationCorrection: (p) => Promise.resolve(applyObservationCorrectionInDb(db, workspaceId, p)),
    applyItemFieldCorrection({ itemVersionId, field, value }) {
      const col = ITEM_FIELD_COLUMNS[field]
      if (!col) return Promise.resolve(false)
      return Promise.resolve(db.prepare(`update item_version set ${col} = ? where workspace_id = ? and id = ?`).run(value, workspaceId, itemVersionId).changes > 0)
    },
    reconcileCorpusStats(atIso) {
      reconcileCorpusStatsInDb(db, workspaceId, atIso)
      return Promise.resolve()
    },
  }
}

function createSqliteProjectionStore(writer: CatalogWriter, clock: Clock): ProjectionStore {
  return {
    listManifestVersions(filter = {}) {
      return Promise.resolve(writer.readOnly((db): readonly ProjectionVersionTarget[] => {
        const clauses = ["manifest_sha256 is not null"]
        const args: unknown[] = []
        if (filter.workspaceId) { clauses.push("workspace_id = ?"); args.push(filter.workspaceId) }
        if (filter.documentVersionId) { clauses.push("id = ?"); args.push(filter.documentVersionId) }
        const rows = db.prepare(`select workspace_id, document_id, id, state, manifest_sha256 from document_version where ${clauses.join(" and ")} order by created_at asc, id asc`)
          .all(...args) as { workspace_id: Id<"ws">; document_id: Id<"doc">; id: Id<"dv">; state: VersionState; manifest_sha256: string }[]
        return rows.map((r) => ({ workspaceId: r.workspace_id, documentId: r.document_id, documentVersionId: r.id, state: r.state, manifestSha256: r.manifest_sha256 }))
      }))
    },
    unitOfWork: <T>(workspaceId: Id<"ws">, fn: (tx: ProjectionTx) => Promise<T>): Promise<T> =>
      writer.unitOfWork((db) => fn(buildProjectionTxInDb(db, workspaceId, clock.now().toISOString()))),
  }
}

const unconfiguredPublishStore: PublishStore = {
  readPublishSnapshot: () => Promise.resolve(null),
  unitOfWork: () => Promise.reject(new Error("PublishStore requires SQLite catalog")),
}

const unconfiguredProjectionStore: ProjectionStore = {
  listManifestVersions: () => Promise.resolve([]),
  unitOfWork: () => Promise.reject(new Error("ProjectionStore requires SQLite catalog")),
}

export function getContainerCreationCount(): number {
  const count = (globalThis as Record<symbol, unknown>)[CONTAINER_COUNT_SYMBOL]
  return typeof count === "number" ? count : 0
}
export function resetSharedContainer(): void { Reflect.deleteProperty(globalThis, CONTAINER_SYMBOL) }
export function getOrCreateContainer(config?: AppConfig): AppContainer {
  const bag = globalThis as Record<symbol, unknown>
  const existing = bag[CONTAINER_SYMBOL] as AppContainer | undefined
  if (existing) return existing
  const created = compose(config ?? loadConfig().config)
  bag[CONTAINER_SYMBOL] = created
  return created
}

function buildDefaultUploadCaps(config: AppConfig): UploadCaps {
  return {
    maxUploadBytes: config.CS_MAX_UPLOAD_MB * 1024 * 1024,
    maxPages: config.CS_MAX_PAGES,
    maxPagePoints: config.CS_MAX_PAGE_POINTS,
    maxFilesPerBatch: DEFAULT_MAX_FILES_PER_BATCH,
    minFreeDiskBytes: DEFAULT_MIN_FREE_DISK_BYTES,
    renderBytesPerPage: config.CS_RENDER_BYTES_PER_PAGE,
    ingestAutoApproveMicros: Math.round(config.CS_INGEST_AUTO_APPROVE_USD * 1_000_000),
    ingestMaxMicrosPerDocument: Math.round(config.CS_INGEST_MAX_USD_PER_DOCUMENT * 1_000_000),
  }
}

function extractUserId(principal: Principal): Id<"usr"> {
  if (principal.kind === "user" || principal.kind === "apiKey") return principal.userId
  if (principal.kind === "system") return principal.actAs.userId
  return "" as Id<"usr">
}

function mergeSourceConfigJson(
  existingJson: string,
  patch: { readonly rootPath?: string; readonly pollMinutes?: number },
): string {
  const prevCfg = JSON.parse(existingJson) as Record<string, unknown>
  const nextCfg: Record<string, unknown> = { ...prevCfg }
  if (patch.rootPath !== undefined) nextCfg.rootPath = patch.rootPath
  if (patch.pollMinutes !== undefined) nextCfg.pollMinutes = patch.pollMinutes
  return JSON.stringify(nextCfg)
}

function estimateModelPageMicros(ruleTable: ValidatedRuleTable, modelId: string, ceilingUsd: number): number {
  const price = ruleTable.pricesById.get(modelId)
  if (!price) return Math.round(ceilingUsd * 1_000_000)
  // Typical stage-1 vision page: ~1,500 input tokens + ~500 output tokens
  const estUsd = (1_500 / 1_000_000) * price.inputPerMTokUsd + (500 / 1_000_000) * price.outputPerMTokUsd + (price.perCallUsd ?? 0)
  return Math.max(100, Math.round(Math.min(ceilingUsd, Math.max(estUsd, 0.0001)) * 1_000_000))
}

function createRuleTablePriceProvider(ruleTable: ValidatedRuleTable): PriceProvider {
  return (): IngestPricing => {
    const stage1Rule =
      ruleTable.rules.find((r) => r.task === "extract.page.detect" && r.when.privacyAtLeast !== "local_only") ??
      ruleTable.rules.find((r) => r.task === "extract.page.detect")
    if (!stage1Rule) return DEFAULT_INGEST_PRICING
    const stage1PerPageMicros = estimateModelPageMicros(ruleTable, stage1Rule.model, stage1Rule.costCeilingUsd)
    const stage1FallbackHopsMicros = stage1Rule.fallbacks.map((fb) =>
      estimateModelPageMicros(ruleTable, fb, stage1Rule.costCeilingUsd),
    )
    return {
      ...DEFAULT_INGEST_PRICING,
      stage1PerPageMicros,
      stage1FallbackHopsMicros,
    }
  }
}

interface RawResolvedItemRow {
  readonly id: Id<"itv">; readonly item_id: Id<"itm">; readonly document_id: Id<"doc">; readonly document_version_id: Id<"dv">
  readonly document_title: string | null; readonly publisher_name: string | null; readonly series_name: string | null
  readonly edition_label: string | null; readonly edition_period: string | null
  readonly page_no: number; readonly ordinal: number; readonly kind: "chart" | "table"; readonly title: string
  readonly title_printed: number; readonly summary: string; readonly status: "staged" | "live" | "superseded"
  readonly crop_sha256: string | null; readonly image_sha256: string | null; readonly live_id: Id<"itv"> | null
}

function mapResolvedItemRow(r: RawResolvedItemRow): ResolvedItemVersion {
  return {
    itemId: r.item_id, itemVersionId: r.id, documentId: r.document_id, documentVersionId: r.document_version_id,
    documentTitle: r.document_title ?? "", publisherName: r.publisher_name, seriesName: r.series_name,
    editionLabel: r.edition_label, editionPeriod: r.edition_period,
    pageNo: r.page_no, ordinal: r.ordinal, kind: r.kind, title: r.title, titlePrinted: r.title_printed === 1,
    summary: r.summary, status: r.status, cropSha256: r.crop_sha256, pageImageSha256: r.image_sha256,
    supersededBy: r.status === "superseded" ? r.live_id : null,
  }
}

const ITEM_RESOLVE_SELECT = `
  select iv.id, iv.item_id, dv.document_id, iv.document_version_id,
         d.title as document_title, pub.name as publisher_name, ps.name as series_name,
         e.label as edition_label, coalesce(e.period_date, e.published_date) as edition_period,
         iv.page_no, iv.ordinal,
         iv.kind, iv.title, iv.title_printed, iv.summary, iv.status, iv.crop_sha256, p.image_sha256,
         (select live.id from item_version live
          where live.workspace_id = iv.workspace_id and live.item_id = iv.item_id and live.status = 'live' limit 1) as live_id
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
  left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no`

function createSqliteItemResolveStore(writer: CatalogWriter): ItemResolveStore {
  return {
    getItemVersion: (wsId, itvId) =>
      Promise.resolve(writer.readOnly((db) => {
        const row = db.prepare(`${ITEM_RESOLVE_SELECT} where iv.workspace_id = ? and iv.id = ? and d.deleted_at is null`).get(wsId, itvId) as RawResolvedItemRow | undefined
        return row ? mapResolvedItemRow(row) : null
      })),
    getLiveItemVersion: (wsId, itemId) =>
      Promise.resolve(writer.readOnly((db) => {
        const row = db.prepare(`${ITEM_RESOLVE_SELECT} where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and d.deleted_at is null limit 1`).get(wsId, itemId) as RawResolvedItemRow | undefined
        return row ? mapResolvedItemRow(row) : null
      })),
    listByDocumentVersion: (wsId, dvId) =>
      Promise.resolve(writer.readOnly((db) =>
        (db.prepare(`${ITEM_RESOLVE_SELECT} where iv.workspace_id = ? and iv.document_version_id = ? and d.deleted_at is null order by iv.page_no asc, iv.ordinal asc`).all(wsId, dvId) as RawResolvedItemRow[]).map(mapResolvedItemRow),
      )),
  }
}

function appendAuditRowInCompose(db: Database.Database, params: {
  readonly idGen: IdGen; readonly scope: WorkspaceScope; readonly action: string
  readonly targetType: string; readonly targetId: string; readonly details: Record<string, unknown>; readonly nowIso: string
}): void {
  const nextSeq = (db.prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?").get(params.scope.workspaceId) as { s: number }).s
  db.prepare(
    `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
  ).run(params.scope.workspaceId, nextSeq, params.idGen.next("aud"), params.nowIso, params.scope.actor.kind, actorIdFor(params.scope.actor), params.action, params.targetType, params.targetId, params.scope.requestId, JSON.stringify(params.details))
}

function enqueueJobRowInCompose(db: Database.Database, params: {
  readonly idGen: IdGen; readonly workspaceId: Id<"ws">; readonly type: string; readonly idempotencyKey: string
  readonly payloadJson: string; readonly budgetMicros?: number | null; readonly priority?: number; readonly progressJson?: string | null; readonly nowIso: string
}): Id<"job"> {
  const id = params.idGen.next("job")
  db.prepare(
    `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, budget_micros, progress_json, created_at, updated_at)
     values (?, ?, ?, 'queued', ?, ?, 5, ?, ?, ?, ?, ?, ?)`,
  ).run(params.workspaceId, id, params.type, params.priority ?? 10, params.nowIso, params.idempotencyKey, params.payloadJson, params.budgetMicros ?? null, params.progressJson ?? null, params.nowIso, params.nowIso)
  return (db.prepare("select id from job where workspace_id = ? and type = ? and idempotency_key = ?").get(params.workspaceId, params.type, params.idempotencyKey) as { id: Id<"job"> }).id
}

function cancelVersionJobsInDb(db: Database.Database, params: {
  readonly idGen: IdGen; readonly scope: WorkspaceScope; readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly inboxItemId: Id<"up"> | null; readonly nowIso: string
}): number {
  const active = db.prepare("select id, state from job where workspace_id = ? and state in ('queued', 'leased') and instr(payload_json, ?) > 0").all(params.scope.workspaceId, params.versionId) as { id: string; state: string }[]
  for (const j of active) {
    if (j.state === "queued") {
      db.prepare("update job set state = 'canceled', cancel_requested_at = ?, finished_at = ?, updated_at = ? where workspace_id = ? and id = ?").run(params.nowIso, params.nowIso, params.nowIso, params.scope.workspaceId, j.id)
    } else {
      db.prepare("update job set cancel_requested_at = coalesce(cancel_requested_at, ?), updated_at = ? where workspace_id = ? and id = ?").run(params.nowIso, params.nowIso, params.scope.workspaceId, j.id)
    }
  }
  const dvBefore = db
    .prepare("select state, budget_micros from document_version where workspace_id = ? and document_id = ? and id = ?")
    .get(params.scope.workspaceId, params.documentId, params.versionId) as
    | { state: string; budget_micros: number | null }
    | undefined
  const wasApproved = dvBefore !== undefined && dvBefore.budget_micros !== null && dvBefore.budget_micros > 0
  db.prepare(
    `update document_version
     set state = case
       when state = 'received' or (state = 'queued' and budget_micros is null) then 'rejected'
       when state in ('queued', 'extracting', 'staged') and budget_micros is not null then 'failed'
       else state
     end
     where workspace_id = ? and document_id = ? and id = ?`,
  ).run(params.scope.workspaceId, params.documentId, params.versionId)
  if (params.inboxItemId) {
    const nextInboxState = wasApproved ? "failed" : "canceled"
    db.prepare(
      "update inbox_item set state = ?, reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ? and state not in ('ready', 'duplicate', 'rejected', 'failed', 'expired')",
    ).run(nextInboxState, params.nowIso, params.scope.workspaceId, params.inboxItemId)
  }
  appendAuditRowInCompose(db, { idGen: params.idGen, scope: params.scope, action: "document_version.cancel", targetType: "document_version", targetId: params.versionId, details: { documentId: params.documentId, documentVersionId: params.versionId }, nowIso: params.nowIso })
  return active.length
}

function createSqliteVersionControlStore(writer: CatalogWriter, idGen: IdGen): VersionControlStore {
  return {
    getVersionTarget: (wsId, docId, dvId) =>
      Promise.resolve(writer.readOnly((db): VersionControlTarget | null => {
        const dv = db.prepare("select id, document_id, state, page_count, publish_blockers_json, budget_micros from document_version where workspace_id = ? and document_id = ? and id = ?").get(wsId, docId, dvId) as { id: Id<"dv">; document_id: Id<"doc">; state: string; page_count: number | null; publish_blockers_json: string | null; budget_micros: number | null } | undefined
        if (!dv) return null
        const inbox = db.prepare("select id, state from inbox_item where workspace_id = ? and document_version_id = ? order by created_at desc limit 1").get(wsId, dvId) as { id: Id<"up">; state: string } | undefined
        return { documentId: dv.document_id, versionId: dv.id, state: dv.state, pageCount: dv.page_count, publishBlockersJson: dv.publish_blockers_json, inboxItemId: inbox?.id ?? null, inboxState: inbox?.state ?? null, budgetMicros: dv.budget_micros }
      })),
    enqueueRetryInTx: (scope, p) =>
      writer.unitOfWork((db) => {
        const dvRow = db.prepare("select state, budget_micros, publish_blockers_json from document_version where workspace_id = ? and document_id = ? and id = ?").get(scope.workspaceId, p.documentId, p.versionId) as { state: string; budget_micros: number | null; publish_blockers_json: string | null } | undefined
        if (!dvRow) {
          throw new IngestError({ status: 404, code: "not_found", title: "Document version not found" })
        }
        const inboxRow = db.prepare("select id, state from inbox_item where workspace_id = ? and document_version_id = ? order by created_at desc limit 1").get(scope.workspaceId, p.versionId) as { id: Id<"up">; state: string } | undefined
        if (!isRetryEligibleTarget({ state: dvRow.state, publishBlockersJson: dvRow.publish_blockers_json, inboxState: inboxRow?.state ?? null, budgetMicros: dvRow.budget_micros })) {
          throw new IngestError({ status: 409, code: "conflict", title: "Document version is not eligible for retry", detail: "Approve or re-approve this version before starting extraction" })
        }
        if (p.pages && dvRow.state !== "published" && dvRow.state !== "staged") {
          throw new IngestError({
            status: 409,
            code: "conflict",
            title: "Page-specific retry requires a staged or published version",
            detail: "Run a full retry on this version before retrying individual pages",
          })
        }
        const activeJob = db
          .prepare(
            `select id from job
             where workspace_id = ?
               and state in ('queued', 'leased')
               and type in ('ingest.extract_version', 'ingest.extract_pages', 'ingest.publish_version')
               and json_extract(payload_json, '$.documentVersionId') = ?
             limit 1`,
          )
          .get(scope.workspaceId, p.versionId) as { id: string } | undefined
        if (activeJob) {
          throw new IngestError({
            status: 409,
            code: "conflict",
            title: "Extraction already in progress for this version",
            detail: "Wait for the active extraction or cancellation to finish before retrying",
          })
        }
        const priorSpent = (
          db
            .prepare(
              `select coalesce(sum(spent_micros), 0) as s
               from job
               where workspace_id = ?
                 and type in ('ingest.extract_version', 'ingest.extract_pages')
                 and json_extract(payload_json, '$.documentVersionId') = ?`,
            )
            .get(scope.workspaceId, p.versionId) as { s: number }
        ).s
        const remainingBudgetMicros = (dvRow.budget_micros ?? 0) - priorSpent
        if (remainingBudgetMicros <= 0) {
          throw new IngestError({
            status: 409,
            code: "conflict",
            title: "Document version budget is exhausted",
            detail: "Re-approve this version with a higher budget before retrying",
          })
        }
        if (!p.pages && dvRow.state === "failed") {
          db.prepare("update document_version set state = 'queued' where workspace_id = ? and document_id = ? and id = ?").run(scope.workspaceId, p.documentId, p.versionId)
          if (p.inboxItemId) {
            db.prepare("update inbox_item set state = 'queued', updated_at = ? where workspace_id = ? and id = ? and state = 'failed'").run(p.nowIso, scope.workspaceId, p.inboxItemId)
          }
        }
        const jobType = p.pages ? "ingest.extract_pages" : "ingest.extract_version"
        const idemKey = p.pages ? `retry:${p.versionId}:${p.pages.join(",")}:${scope.requestId}` : `retry:${p.versionId}:all:${scope.requestId}`
        const jobId = enqueueJobRowInCompose(db, {
          idGen, workspaceId: scope.workspaceId, type: jobType, idempotencyKey: idemKey,
          payloadJson: JSON.stringify({ documentId: p.documentId, documentVersionId: p.versionId, inboxItemId: p.inboxItemId, ...(p.pages ? { pages: p.pages, force: true } : {}) }),
          budgetMicros: remainingBudgetMicros,
          progressJson: JSON.stringify({ documentId: p.documentId, versionId: p.versionId }),
          nowIso: p.nowIso,
        })
        appendAuditRowInCompose(db, { idGen, scope, action: "document_version.retry", targetType: "document_version", targetId: p.versionId, details: { documentId: p.documentId, documentVersionId: p.versionId, jobId }, nowIso: p.nowIso })
        return Promise.resolve(jobId)
      }),
    cancelVersionJobsInTx: (scope, p) => writer.unitOfWork((db) => Promise.resolve(cancelVersionJobsInDb(db, { idGen, scope, ...p }))),
    reapproveVersionInTx: (scope, p) =>
      writer.unitOfWork((db) => {
        db.prepare("update document_version set state = 'queued', budget_micros = ?, publish_blockers_json = null where workspace_id = ? and document_id = ? and id = ?").run(p.budgetMicros, scope.workspaceId, p.documentId, p.versionId)
        if (p.inboxItemId) {
          db.prepare("update inbox_item set state = 'queued', approved_by = coalesce(?, approved_by), approved_at = ?, updated_at = ? where workspace_id = ? and id = ?").run(p.approvedBy, p.nowIso, p.nowIso, scope.workspaceId, p.inboxItemId)
        }
        const jobId = enqueueJobRowInCompose(db, {
          idGen, workspaceId: scope.workspaceId, type: "ingest.extract_version", idempotencyKey: `reapprove:${p.versionId}:${scope.requestId}`,
          payloadJson: JSON.stringify({ documentId: p.documentId, documentVersionId: p.versionId, inboxItemId: p.inboxItemId }),
          budgetMicros: p.budgetMicros,
          progressJson: JSON.stringify({ documentId: p.documentId, versionId: p.versionId }),
          nowIso: p.nowIso,
        })
        appendAuditRowInCompose(db, { idGen, scope, action: "document_version.reapprove", targetType: "document_version", targetId: p.versionId, details: { documentId: p.documentId, documentVersionId: p.versionId, jobId }, nowIso: p.nowIso })
        return Promise.resolve(jobId)
      }),
  }
}

function createStage1CacheStore(writer: CatalogWriter): ExtractionCacheStore {
  return {
    findReusableArtifact: (lookup) =>
      Promise.resolve(writer.readOnly((db): ExtractionArtifactRecord | null => {
        const r = db.prepare(
          `select workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at
           from extraction_artifact
           where workspace_id = ? and extractor_fingerprint = ? and render_sha256 = ? and status in ('ok', 'blank')
           order by created_at desc limit 1`,
        ).get(lookup.workspaceId, lookup.extractorFingerprint, lookup.renderSha256) as {
          workspace_id: Id<"ws">; id: Id<"art">; extractor_fingerprint: string; render_sha256: string
          schema_version: number; blob_sha256: string; status: ExtractionArtifactRecord["status"]; created_at: string
        } | undefined
        return r ? { workspaceId: r.workspace_id, id: r.id, extractorFingerprint: r.extractor_fingerprint, renderSha256: r.render_sha256, schemaVersion: r.schema_version, blobSha256: r.blob_sha256, status: r.status, createdAt: r.created_at } : null
      })),
  }
}

function buildStage1Readers(writer: CatalogWriter): Pick<Stage1Store, "loadVersionContext" | "listPreviousLiveItems" | "listStagedPages" | "listClaimedItemIds" | "isJobCancelRequested" | "findOtherPublishedByPdfSha"> {
  return {
    loadVersionContext: (wsId, dvId) =>
      Promise.resolve(writer.readOnly((db): VersionExtractContextRow | null => {
        const r = db.prepare(
          `select dv.document_id, dv.id, dv.version_no, dv.pdf_sha256, dv.page_count, dv.state, dv.budget_micros,
                  d.published_version_id,
                  (select i.id from inbox_item i where i.workspace_id = dv.workspace_id and i.document_version_id = dv.id order by i.created_at desc limit 1) as inbox_id
           from document_version dv join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
           where dv.workspace_id = ? and dv.id = ?`,
        ).get(wsId, dvId) as { document_id: Id<"doc">; id: Id<"dv">; version_no: number; pdf_sha256: string; page_count: number | null; state: string; budget_micros: number | null; published_version_id: Id<"dv"> | null; inbox_id: Id<"up"> | null } | undefined
        if (!r) return null
        return {
          documentId: r.document_id, documentVersionId: r.id, versionNo: r.version_no, pdfSha256: r.pdf_sha256,
          pageCount: r.page_count, state: r.state, budgetMicros: r.budget_micros, inboxItemId: r.inbox_id,
          previousPublishedVersionId: r.published_version_id && r.published_version_id !== r.id ? r.published_version_id : null,
        }
      })),
    listPreviousLiveItems: (wsId, prevDvId) =>
      Promise.resolve(writer.readOnly((db): readonly PreviousItemRef[] =>
        (db.prepare("select item_id, kind, title, parent_figure_title, panel_label, summary, search_text, page_no, ordinal from item_version where workspace_id = ? and document_version_id = ? and status = 'live' order by page_no asc, ordinal asc").all(wsId, prevDvId) as { item_id: Id<"itm">; kind: "chart" | "table"; title: string; parent_figure_title: string | null; panel_label: string | null; summary: string; search_text: string; page_no: number; ordinal: number }[])
          .map((r) => ({ itemId: r.item_id, kind: r.kind, title: r.title, parentFigureTitle: r.parent_figure_title, panelLabel: r.panel_label, summary: r.summary, canonicalHashInput: r.search_text, pageNo: r.page_no, ordinal: r.ordinal })),
      )),
    listStagedPages: (wsId, dvId) =>
      Promise.resolve(writer.readOnly((db): readonly StagedPageRecord[] =>
        (db.prepare(
          `select p.page_no, p.status, p.artifact_id, a.blob_sha256, p.render_sha256, p.image_sha256, p.text_sha256,
                  (select count(*) from item_version iv where iv.workspace_id = p.workspace_id and iv.document_version_id = p.document_version_id and iv.page_no = p.page_no and iv.status <> 'superseded') as item_count
           from page p left join extraction_artifact a on a.workspace_id = p.workspace_id and a.id = p.artifact_id
           where p.workspace_id = ? and p.document_version_id = ? order by p.page_no asc`,
        ).all(wsId, dvId) as { page_no: number; status: PageStatus; artifact_id: Id<"art"> | null; blob_sha256: string | null; render_sha256: string | null; image_sha256: string | null; text_sha256: string | null; item_count: number }[])
          .map((r) => ({ pageNo: r.page_no, status: r.status, artifactId: r.artifact_id, blobSha256: r.blob_sha256, renderSha256: r.render_sha256, imageSha256: r.image_sha256, textSha256: r.text_sha256, itemCount: r.item_count })),
      )),
    listClaimedItemIds: (wsId, dvId) =>
      Promise.resolve(writer.readOnly((db) =>
        (db.prepare("select distinct item_id from item_version where workspace_id = ? and document_version_id = ?").all(wsId, dvId) as { item_id: Id<"itm"> }[]).map((r) => r.item_id),
      )),
    isJobCancelRequested: (wsId, jobId) =>
      Promise.resolve(writer.readOnly((db) => {
        const r = db.prepare("select state, cancel_requested_at from job where workspace_id = ? and id = ?").get(wsId, jobId) as { state: string; cancel_requested_at: string | null } | undefined
        return !r || r.state === "canceled" || r.cancel_requested_at !== null
      })),
    findOtherPublishedByPdfSha: (wsId, dvId, pdfSha256) =>
      Promise.resolve(writer.readOnly((db) => {
        const row = db.prepare("select dv.document_id, dv.id from document_version dv join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id where dv.workspace_id = ? and dv.pdf_sha256 = ? and dv.id <> ? and dv.state = 'published' and d.deleted_at is null limit 1").get(wsId, pdfSha256, dvId) as { document_id: Id<"doc">; id: Id<"dv"> } | undefined
        return row ? { documentId: row.document_id, versionId: row.id } : null
      })),
  }
}

function buildStage1Writers(writer: CatalogWriter, idGen: IdGen): Omit<Stage1Store, "cache" | "loadVersionContext" | "listPreviousLiveItems" | "listStagedPages" | "listClaimedItemIds" | "isJobCancelRequested" | "findOtherPublishedByPdfSha"> {
  return {
    markVersionExtracting: (p) => writer.write((db) => {
      db.prepare("update document_version set state = 'extracting', extractor_fingerprint = ? where workspace_id = ? and id = ? and state in ('received', 'queued', 'extracting', 'staged')").run(p.extractorFingerprint, p.workspaceId, p.documentVersionId)
      if (p.inboxItemId) db.prepare("update inbox_item set state = 'ingesting', updated_at = ? where workspace_id = ? and id = ? and state in ('queued', 'needs_approval', 'ingesting')").run(p.nowIso, p.workspaceId, p.inboxItemId)
    }),
    markVersionNeedsReview: (p) => writer.write((db) => {
      db.prepare("update document_version set state = 'staged', publish_blockers_json = ?, staged_at = coalesce(staged_at, ?) where workspace_id = ? and id = ? and state <> 'published'").run(JSON.stringify([{ code: p.reason, message: p.message }]), p.nowIso, p.workspaceId, p.documentVersionId)
      if (p.inboxItemId) db.prepare("update inbox_item set state = 'needs_approval', updated_at = ? where workspace_id = ? and id = ? and state not in ('ready', 'duplicate')").run(p.nowIso, p.workspaceId, p.inboxItemId)
    }),
    markVersionFailed: (p) => writer.write((db) => {
      db.prepare("update document_version set state = 'failed' where workspace_id = ? and id = ? and state not in ('published', 'superseded', 'rejected')").run(p.workspaceId, p.documentVersionId)
      if (p.inboxItemId) {
        db.prepare("update inbox_item set state = 'failed', reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ? and state not in ('ready', 'duplicate', 'canceled', 'rejected')").run(p.nowIso, p.workspaceId, p.inboxItemId)
      }
    }),
    recordPageAssets: (p) => writer.write((db) => {
      const ins = db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, dpi, created_at) values (?, ?, ?, ?, ?, 'image/jpeg', ?, 120, ?)")
      if (p.imageSha256) ins.run(p.workspaceId, idGen.next("ast"), p.documentVersionId, "page", p.imageSha256, p.pageNo, p.nowIso)
      for (const cropSha of p.cropSha256s) ins.run(p.workspaceId, idGen.next("ast"), p.documentVersionId, "crop", cropSha, p.pageNo, p.nowIso)
    }),
    clearPageItemsForRetry: (wsId, dvId, pageNo) => writer.write((db) => {
      // Stage-2 rows hang off the page's item versions; they go first so the item delete passes the foreign keys.
      const ivs = "select id from item_version where workspace_id = ? and document_version_id = ? and page_no = ?"
      db.prepare(`delete from observation where workspace_id = ? and series_id in (select id from series where workspace_id = ? and item_version_id in (${ivs}))`).run(wsId, wsId, wsId, dvId, pageNo)
      for (const table of ["series", "chart_axis", "chart", "table_cell", "data_table"]) {
        db.prepare(`delete from ${table} where workspace_id = ? and item_version_id in (${ivs})`).run(wsId, wsId, dvId, pageNo)
      }
      db.prepare(`update item_version set continues_from_id = null where workspace_id = ? and continues_from_id in (${ivs})`).run(wsId, wsId, dvId, pageNo)
      db.prepare("delete from item_version where workspace_id = ? and document_version_id = ? and page_no = ?").run(wsId, dvId, pageNo)
    }),
    upsertLiveRetryPage: (p) => writer.write((db) => {
      if (p.supersedeExisting) {
        const existingLive = db
          .prepare("select id from item_version where workspace_id = ? and document_version_id = ? and page_no = ? and status = 'live' order by ordinal asc, id asc")
          .all(p.workspaceId, p.page.documentVersionId, p.page.pageNo) as { id: string }[]
        if (existingLive.length > 0) {
          const maxOrd = (
            db
              .prepare("select coalesce(max(ordinal), 0) as m from item_version where workspace_id = ? and document_version_id = ? and page_no = ?")
              .get(p.workspaceId, p.page.documentVersionId, p.page.pageNo) as { m: number }
          ).m
          let nextOrd = Math.max(LIVE_RETRY_SUPERSEDED_ORDINAL_BASE, maxOrd) + 1
          const supStmt = db.prepare("update item_version set status = 'superseded', ordinal = ? where workspace_id = ? and id = ?")
          for (const row of existingLive) {
            supStmt.run(nextOrd, p.workspaceId, row.id)
            nextOrd += 1
          }
        }
      }
      upsertCanonicalPageInDb({ db, workspaceId: p.workspaceId, nowIso: p.nowIso, page: p.page, blobSha256: p.blobSha256, artifactId: p.artifactId, itemStatus: "live" })
      reconcileCorpusStatsInDb(db, p.workspaceId, p.nowIso)
    }),
    updatePublishedManifest: (p) => writer.write((db) => {
      db.prepare("update document_version set manifest_sha256 = ? where workspace_id = ? and id = ?").run(p.manifestSha256, p.workspaceId, p.documentVersionId)
    }),
    enqueuePublishVersion: (p) => writer.write((db) => {
      const active = db
        .prepare(
          `select id from job
           where workspace_id = ? and type = 'ingest.publish_version'
             and state in ('queued', 'leased')
             and json_extract(payload_json, '$.documentVersionId') = ?
           limit 1`,
        )
        .get(p.workspaceId, p.documentVersionId) as { id: Id<"job"> } | undefined
      if (active) return active.id
      const baseKey = `publish:${p.documentVersionId}`
      const existingBase = db
        .prepare("select id from job where workspace_id = ? and type = 'ingest.publish_version' and idempotency_key = ?")
        .get(p.workspaceId, baseKey) as { id: Id<"job"> } | undefined
      return enqueueJobRowInCompose(db, {
        idGen, workspaceId: p.workspaceId, type: "ingest.publish_version", priority: 20,
        idempotencyKey: existingBase ? `${baseKey}:${idGen.next("job")}` : baseKey,
        payloadJson: JSON.stringify({ documentId: p.documentId, documentVersionId: p.documentVersionId, inboxItemId: p.inboxItemId }),
        progressJson: JSON.stringify({ documentId: p.documentId, versionId: p.documentVersionId }),
        nowIso: p.nowIso,
      })
    }),
    markDuplicateAtPublishInTx: (p) => writer.write((db) => {
      if (p.inboxItemId) db.prepare("update inbox_item set state = 'duplicate', duplicate_of_document_id = ?, reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ?").run(p.duplicateOfDocumentId, p.nowIso, p.workspaceId, p.inboxItemId)
      db.prepare("update document_version set state = 'rejected' where workspace_id = ? and id = ? and state <> 'published'").run(p.workspaceId, p.documentVersionId)
    }),
  }
}

// Stage 2 runs only where the config dir ships a method selection (config/extraction/selection.json).
function buildStage2Runner(params: { readonly configDir: string | undefined; readonly stage1: Stage1Deps; readonly ruleTable: ValidatedRuleTable }) {
  const configDir = params.configDir ?? path.join(process.cwd(), "config")
  if (!hasExtractionSelection(configDir)) return
  const { stage1, ruleTable } = params
  const extractor = createStage2Extractor({
    selection: loadExtractionSelection(configDir),
    prompts: loadStage2Prompts(configDir),
    gateway: stage1.gateway,
    privacyLevel: stage1.privacyLevel,
    tables: createPopplerGridTableExtractor({ pdf: stage1.pdf }),
    pathV: createPathVReader({ sandbox: stage1.sandbox, pdf: stage1.pdf }),
    pdf: stage1.pdf,
    nextSeriesId: () => stage1.idGen.next("ser"),
    minCalibCharts: DEFAULT_ERROR_ABS_MIN_CHARTS,
    errorBounds: (ruleId) => ruleTable.rules.find((r) => r.id === ruleId)?.errorAbsByShape,
  })
  return createStage2Runner({ stage1, extractor })
}

function createSqliteStage1Store(writer: CatalogWriter, idGen: IdGen): Stage1Store {
  return {
    cache: createStage1CacheStore(writer),
    ...buildStage1Readers(writer),
    ...buildStage1Writers(writer, idGen),
  }
}

function buildIngestService(params: {
  readonly config: AppConfig; readonly writer: CatalogWriter | null; readonly clock: Clock; readonly idGen: IdGen
  readonly disk: DiskSpace; readonly blobs: BlobStore; readonly leases: LeaseStore; readonly ruleTable: ValidatedRuleTable; readonly overrides: ComposeOverrides
}): IngestService | undefined {
  const { config, writer, clock, idGen, disk, blobs, leases, ruleTable, overrides } = params
  if (!writer) return undefined
  const defaultCaps = buildDefaultUploadCaps(config)
  const sandbox = overrides.sandbox ?? createPosixSandboxRunner({ mode: config.CS_PARSER_SANDBOX })
  const store = createSqliteIngestStore({ writer, clock, idGen })
  const leaseCoord = createLeaseCoordinator({ leases, clock, ttlMs: config.CS_JOB_LEASE_MS, maxWaitMs: config.CS_BLOBS_LEASE_WAIT_MS })
  const uploadDeps = {
    dataRoot: config.CS_DATA_ROOT, defaultCaps, densities: loadDensityProfile(),
    getPrices: overrides.getPrices ?? createRuleTablePriceProvider(ruleTable),
    store, disk, pdf: overrides.pdf ?? createPopplerPdfProcessor({ sandbox }), clock,
  }
  const syncDeps = { ...uploadDeps, scanner: overrides.sourceScanner ?? createFsSourceFolderScanner() }
  return {
    store,
    createUpload: (principal, input, ctx) => createUploadSession(uploadDeps, { principal, input, requestId: ctx.requestId }),
    uploadContent: (principal, input, ctx) => uploadSessionContent(uploadDeps, { principal, inboxItemId: input.inboxItemId, stream: input.stream, requestId: ctx.requestId }),
    completeUpload: (principal, input, ctx) => completeUploadSession(uploadDeps, { principal, inboxItemId: input.inboxItemId, autoStart: input.autoStart, requestId: ctx.requestId, afterEnqueueInTx: ctx.afterEnqueueInTx }),
    getUpload: (principal, id) => store.getInboxItem(toWorkspaceScope(principal, "get-upload").workspaceId, id),
    approveDocumentVersion: (principal, input, ctx) => approveDocumentVersionOp(
      { store: store.approval, clock, maxMicrosPerDocument: defaultCaps.ingestMaxMicrosPerDocument },
      { scope: toWorkspaceScope(principal, ctx.requestId), userId: extractUserId(principal), documentId: input.documentId, versionId: input.versionId },
    ),
    listSources: (principal) => store.listSources(toWorkspaceScope(principal, "list-sources").workspaceId),
    createFolderSource: (principal, input, ctx) => createFolderSourceOp({ store, clock }, { principal, ...input, requestId: ctx.requestId }),
    updateSource: async (principal, input, ctx) => {
      const scope = toWorkspaceScope(principal, ctx.requestId)
      const existing = await store.getSource(scope.workspaceId, input.sourceId)
      return existing ? store.updateSourceInTx(scope, { id: input.sourceId, name: input.name, state: input.state, configJson: mergeSourceConfigJson(existing.configJson, input), nowIso: clock.now().toISOString() }) : null
    },
    deleteSource: (principal, id, ctx) => store.deleteSourceInTx(toWorkspaceScope(principal, ctx.requestId), id, clock.now().toISOString()),
    triggerSourceSync: (principal, sourceId, ctx) => triggerSourceSyncOp({ store, clock }, { principal, sourceId, requestId: ctx.requestId }),
    runPreflightJob: (ctx, payload) => runPreflightJobOp(
      { dataRoot: config.CS_DATA_ROOT, defaultCaps, store, blobs, clock, withBlobsLease: (o, fn) => leaseCoord.withLease({ name: "blobs", ownerId: o }, fn) },
      { scope: { workspaceId: ctx.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.requestId }, leaseOwner: ctx.leaseOwner },
      payload,
    ),
    runSourceSyncJob: (ctx, payload) => runSourceSyncJobOp(syncDeps, { workspaceId: ctx.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.requestId }, payload),
    runUploadGc: () => runUploadGcOp({ dataRoot: config.CS_DATA_ROOT, store, clock }),
    reclaimDeadReservations: () => reclaimDeadIngestingReservations(store, clock.now().toISOString()),
  }
}

export function compose(config: AppConfig, overrides: ComposeOverrides = {}): AppContainer {
  const bag = globalThis as Record<symbol, unknown>
  bag[CONTAINER_COUNT_SYMBOL] = (typeof bag[CONTAINER_COUNT_SYMBOL] === "number" ? bag[CONTAINER_COUNT_SYMBOL] : 0) + 1
  const clock = overrides.clock ?? systemClock
  const idGen = overrides.idGen ?? createNodeIdGen(clock)
  const disk = overrides.disk ?? createFsDiskSpace()
  const hasher = overrides.hasher ?? nodeHasher
  const catalogFiles = overrides.catalogFiles ?? createSqliteCatalogFiles()
  const role: CatalogRole = overrides.role ?? "web"
  const ownedStore: SqliteCatalogStore | null = overrides.catalog ? null : createSqliteCatalogStore({ dbPath: path.join(config.CS_DATA_ROOT, "catalog.db"), clock, idGen, role, busyTimeoutMs: config.CS_DB_BUSY_TIMEOUT_MS })
  const catalog: CatalogStore = overrides.catalog ?? (ownedStore as CatalogStore)
  const writer = getSqliteWriter(catalog)
  const sqliteJobs: SqliteJobQueue | null = ownedStore
    ? createSqliteJobQueue({
        writer: ownedStore.writer,
        clock,
        idGen,
        defaultLeaseMs: config.CS_JOB_LEASE_MS,
        maxRunningPerWorkspace: config.CS_JOB_MAX_RUNNING_PER_WORKSPACE,
        maxCompactQueueWaitS: config.CS_PURGE_COMPACT_MAX_QUEUE_S,
      })
    : null
  const jobs: JobQueue = overrides.jobs ?? sqliteJobs ?? createMemoryJobQueue({ clock, idGen })
  const leases: LeaseStore = overrides.leases ?? (writer ? createSqliteLeaseStore({ writer, clock }) : createNoopLeaseStore())
  const schedules: ScheduleStore | null = overrides.schedules ?? (ownedStore ? createSqliteScheduleStore({ writer: ownedStore.writer, clock, idGen }) : null)
  const rawFsBlobs: FsBlobStore | null = !overrides.blobs && writer
    ? createFsBlobStore({ dataRoot: config.CS_DATA_ROOT, writer, clock, role })
    : null
  // deleteUnreferenced manages its own transactions (AC-16 [r7#1b]), so it is exempt from the guard.
  const blobs = txnGuard(overrides.blobs ?? rawFsBlobs ?? unconfiguredBlobs, { name: "BlobStore", exempt: ["deleteUnreferenced"] })
  const localPrincipal = createLocalPrincipalService({ catalog, clock, idGen,
    speechCapabilities: workspace => speechCapabilities(ruleTable, workspace, config.CS_PRIVACY_LEVEL),
  })
  const idempotency = writer ? createSqliteIdempotencyStore(writer) : createMemoryIdempotencyStore()
  const sseHub = createSseHub({ maxPerPrincipal: config.CS_SSE_MAX_PER_PRINCIPAL })
  const usageService = writer ? createUsageService({ writer, clock, idGen }) : undefined
  const publishHooks = createPublishHookRegistry()
  const purgeHooks = createPurgeHookRegistry()
  // refuse-trashed MUST be the first beforeFlip hook (before keyword index upsert) and an inTransaction check (D178, V5A-15)
  if (writer) {
    registerRefuseTrashedHooks(publishHooks, {
      isDocumentTrashed: (wsId, docId) =>
        writer.readOnly((db) => {
          const row = db
            .prepare("select deleted_at from document where workspace_id = ? and id = ?")
            .get(wsId, docId) as { readonly deleted_at: string | null } | undefined
          return row?.deleted_at !== null
        }),
    })
  }
  registerAssetVariantsPublishHook(publishHooks, { clock })
  const publishStore = writer ? createSqlitePublishStore({ writer, clock, idGen }) : unconfiguredPublishStore
  const projectionStore = writer ? createSqliteProjectionStore(writer, clock) : unconfiguredProjectionStore
  const publishService = createPublishService({ store: publishStore, blobs, leases, hooks: publishHooks, clock, idGen, defaultLeaseTtlMs: config.CS_JOB_LEASE_MS })
  const projectionService = createProjectionService({ store: projectionStore, blobs, clock })
  let cachedToken: string | null = null
  const getLocalToken = (): string => { cachedToken ??= ensureLocalToken(config.CS_DATA_ROOT); return cachedToken }
  const ruleTable = overrides.ruleTable ?? resolveRuntimeRuleTable({ configDir: config.CS_CONFIG_DIR, rulesFile: config.CS_MODEL_RULES_FILE, hasher })
  const ingestService = buildIngestService({ config, writer, clock, idGen, disk, blobs, leases, ruleTable, overrides })
  const shutdownHooks: ShutdownHook[] = [() => { sseHub.shutdownAll() }]
  let hasLimitsAtCompose = false
  if (usageService) {
    try {
      hasLimitsAtCompose = usageService.hasAnyLimits()
    } catch {
      hasLimitsAtCompose = false
    }
  }
  const webStartHooks: WebStartHook[] = [
    createTokenUrlWebStartHook(getLocalToken),
    ({ url }) => {
      const mcpUrl = `${url.replace(/\/+$/, "")}/mcp`
      const capNotice = usageService && !hasLimitsAtCompose ? " (no spend cap is set)" : ""
      process.stdout.write(`MCP endpoint: ${mcpUrl}${capNotice}\n`)
    },
    () => { process.stdout.write(`${formatFirstRunPrivacyNotice(config.CS_PRIVACY_LEVEL)}\n`) },
  ]
  const usageMeter = createUsageMeter({
    store: writer ? createSqliteUsageStore(writer) : createMemoryUsageStore(),
    clock,
    idGen,
  })
  const gatewayTransport =
    overrides.gatewayTransport ??
    createOpenRouterTransport({
      baseUrl: config.CS_MODEL_BASE_URL,
      apiKey: config.OPENROUTER_API_KEY,
      requireApiKeyForRemote: true,
    })
  const rawGateway =
    overrides.gateway ??
    createGateway({ table: ruleTable, transport: gatewayTransport, meter: usageMeter, hasher, clock, idGen, role })
  // Pure route() is synchronous with no I/O; call() is guarded against open catalog transactions (AC-16 [r7#1d]).
  const gateway = txnGuard(rawGateway, { name: "Gateway", exempt: ["route"] })
  const itemService = writer ? createItemReadService(createSqliteItemResolveStore(writer)) : undefined
  const versionService = writer
    ? createVersionControlService({
        store: createSqliteVersionControlStore(writer, idGen),
        clock,
        maxMicrosPerDocument: Math.round(config.CS_INGEST_MAX_USD_PER_DOCUMENT * 1_000_000),
      })
    : undefined
  const sandbox = overrides.sandbox ?? createPosixSandboxRunner({ mode: config.CS_PARSER_SANDBOX })
  const pdfProc = overrides.pdf ?? createPopplerPdfProcessor({ sandbox })
  const stage1LeaseCoord = createLeaseCoordinator({ leases, clock, ttlMs: config.CS_JOB_LEASE_MS, maxWaitMs: config.CS_BLOBS_LEASE_WAIT_MS })
  const stage1Deps: Stage1Deps | undefined =
    writer && ingestService
      ? {
            dataRoot: config.CS_DATA_ROOT,
            privacyLevel: config.CS_PRIVACY_LEVEL,
            store: createSqliteStage1Store(writer, idGen),
            ingestStore: ingestService.store,
            blobs,
            gateway,
            usageMeter,
            publish: publishService,
            pdf: pdfProc,
            sandbox,
            clock,
            hasher,
            idGen,
            withBlobsLease: (o, fn) => stage1LeaseCoord.withLease({ name: "blobs", ownerId: o }, fn),
          }
      : undefined
  const managedIndex = createManagedSqliteIndexFactory({
    dataRoot: config.CS_DATA_ROOT,
    writer,
    ruleTable,
    privacyLevel: config.CS_PRIVACY_LEVEL,
    role,
    busyTimeoutMs: config.CS_DB_BUSY_TIMEOUT_MS,
    overrideIndex: overrides.searchIndex,
  })
  const searchIndex = managedIndex.factory.getActiveIndex()
  const lazyEmbedCache = overrides.embedCache
    ? null
    : createLazySqliteEmbedCache({
        dbPath: path.join(config.CS_DATA_ROOT, "cache", "embeddings.db"),
        role,
        busyTimeoutMs: config.CS_DB_BUSY_TIMEOUT_MS,
      })
  const embedCache: EmbedCache = overrides.embedCache ?? (lazyEmbedCache as EmbedCache)
  shutdownHooks.push(async () => {
    await managedIndex.closeAll()
    lazyEmbedCache?.close()
  })
  const vectorStoreEnabled = config.CS_VECTOR_STORE !== "none"
  const aliases = loadAliasesFromFs(config.CS_CONFIG_DIR)
  const indexCatalogStore = writer ? createSqliteIndexCatalogStore(writer) : null
  const indexService = indexCatalogStore
    ? createIndexService({
        store: indexCatalogStore,
        indexFactory: managedIndex.factory,
        embedCache,
        gateway,
        usageMeter,
        leases,
        blobs,
        aliases,
        clock,
        hasher,
        batchSize: config.CS_INDEX_BATCH_SIZE,
        vectorStoreEnabled,
        indexImagesEnabled: config.CS_INDEX_IMAGES,
        privacyLevel: config.CS_PRIVACY_LEVEL,
        getLocalPrincipal: () => localPrincipal.getLocalPrincipal(),
      })
    : undefined
  if (indexService && indexCatalogStore) {
    registerIndexPublishHooks(publishHooks, {
      indexService,
      indexStore: indexCatalogStore,
      vectorStoreEnabled,
      onPublishCrash: overrides.onPublishCrash,
    })
  }
  const stage1Service =
    stage1Deps && ingestService
      ? createStage1IngestJobsService({
          stage1: stage1Deps,
          ingest: ingestService,
          publish: publishService,
          jobs,
          clock,
          onJobAttempt: overrides.onJobAttempt,
          stage2: buildStage2Runner({ configDir: config.CS_CONFIG_DIR, stage1: stage1Deps, ruleTable }),
          onLiveRetryComplete: async ({ scope, documentId, documentVersionId, jobId, refreshGeneration }) => {
            if (!indexService) return
            await refreshLiveRetrySearchIndex({
              scope,
              documentId,
              documentVersionId,
              jobId,
              refreshGeneration,
              indexService,
              jobs,
              vectorStoreEnabled,
              findExistingVectorJobState: writer
                ? (wsId, key) =>
                    writer.readOnly((db) => {
                      const row = db
                        .prepare("select state from job where workspace_id = ? and type = 'index.vectors' and idempotency_key = ?")
                        .get(wsId, key) as { readonly state: JobState } | undefined
                      return row?.state ?? null
                    })
                : undefined,
              restoreVectorReady: indexCatalogStore
                ? (wsId, dvId) =>
                    indexCatalogStore.upsertIndexState({
                      workspaceId: wsId,
                      documentVersionId: dvId,
                      indexName: "default",
                      generation: managedIndex.factory.getActiveIndex().info.generation,
                      vectorState: "ready",
                      updatedAt: clock.now().toISOString(),
                    })
                : undefined,
            })
          },
        })
      : undefined
  let cachedCursorSecret: string | null = null
  const cursorSigner = createHmacCursorSigner(() => {
    cachedCursorSecret ??= ensureCursorSecret(config.CS_DATA_ROOT)
    return cachedCursorSecret
  })
  const searchService = writer
    ? createSearchService({
        getActiveIndex: () => managedIndex.factory.getActiveIndex(),
        catalog: createSqliteSearchCatalogStore(writer),
        calibration: loadStrengthCalibrationFromFs(config.CS_CONFIG_DIR),
        cursorSigner,
        aliases,
        gateway,
        usageMeter,
        embedCache,
        hasher,
        privacyLevel: config.CS_PRIVACY_LEVEL,
      })
    : undefined
  const itemSourceService = writer ? createItemSourceService(writer, blobs) : undefined
  const pageSourceService = writer ? createPageSourceService({ writer, blobs, pdf: pdfProc }) : undefined
  const baseAssetsService = writer
    ? createAssetsService({
        writer,
        blobs,
        leases,
        clock,
        idGen,
        assetWidths: config.CS_ASSET_WIDTHS,
        leaseTtlMs: config.CS_JOB_LEASE_MS,
      })
    : undefined
  const itemCitationService = writer ? createItemCitationService({ writer, blobs }) : undefined
  const itemDataService = writer ? createItemDataService({ writer, blobs }) : undefined
  const itemPlotlyService = itemDataService
    ? createItemPlotlyService({ itemData: itemDataService })
    : undefined
  const itemCropService =
    baseAssetsService && itemCitationService
      ? createItemCropService({ assets: baseAssetsService, citations: itemCitationService })
      : undefined
  const assetsService =
    baseAssetsService && itemCropService
      ? wrapAssetsWithCitationCrop(baseAssetsService, itemCropService)
      : baseAssetsService
  const directExportService =
    itemDataService && itemCitationService && itemCropService
      ? createDirectExportService({
          itemData: itemDataService,
          citations: itemCitationService,
          crops: itemCropService,
        })
      : undefined
  const exportsService =
    writer && directExportService
      ? createExportsService({
          writer,
          blobs,
          leases,
          clock,
          idGen,
          directExport: directExportService,
          leaseTtlMs: config.CS_JOB_LEASE_MS,
          getLocalPrincipal: () => localPrincipal.getLocalPrincipal(),
        })
      : undefined
  purgeHooks.register(createExportsPurgeHook())
  purgeHooks.register(createAsksPurgeHook())
  purgeHooks.register(collectionPurgeHook())
  purgeHooks.register(createDashboardsPurgeHook())
  const saveReplay: AskStorage["saveReplay"] = async (db,scope,result) => {
    const hook = txIdempotencyStorage.getStore()
    if (hook) await hook.applyInTx({ idempotency:applyDoneInTx(db as Database.Database,scope,clock.now().toISOString()) } as CatalogTx,
      result.status,result.body)
  }
  const askDeps = writer && searchService && itemDataService ? { writer, config, clock, idGen, gateway, hasher,
    search: searchService, itemData: itemDataService, meter: usageMeter, saveReplay, blobs, pdf: pdfProc,
    getSearchIndex: () => managedIndex.factory.getActiveIndex() } : undefined
  const dashboards = writer && itemDataService && itemCitationService ? createDashboardService({
    writer, clock, idGen, gateway, hasher, meter: usageMeter, config, saveReplay,
    citations: itemCitationService, itemData: itemDataService,
    search: createSearchService({ getActiveIndex: () => managedIndex.factory.getActiveIndex(),
      catalog: createSqliteSearchCatalogStore(writer), calibration: loadStrengthCalibrationFromFs(config.CS_CONFIG_DIR), cursorSigner, aliases }),
  }) : undefined
  const askConfigDir = config.CS_CONFIG_DIR ?? path.join(process.cwd(), "config")
  const hasAnswerPrompts =
    existsSync(path.join(askConfigDir, "prompts", "answer-plan.md")) &&
    existsSync(path.join(askConfigDir, "prompts", "answer-write.md"))
  const askSettings =
    ruleTable.rules.some((r) => r.task === "answer.plan") && hasAnswerPrompts
      ? loadAnswerSettings(askConfigDir, ruleTable.tableVersion, hasher)
      : undefined
  const chat = writer ? createChatService({ config, ruleTable, writer, clock, hasher }) : undefined
  const conversations =
    writer && chat
      ? createConversationService({ config, writer, clock, idGen, hasher, gateway, chat, saveReplay })
      : undefined
  const asks = askDeps ? createAskService(askDeps, () => {
    if (!askSettings) throw new Error("Answer policy unavailable")
    return {...askDeps, settings: askSettings, ...(chat ? { chat } : {})}
  }) : undefined
  if (asks) shutdownHooks.push(() => { asks.close() })
  const collectionStorage = writer ? { writer, clock, idGen, saveReplay, cursorSigner } : undefined
  const documentsService = writer
    ? createDocumentsService({ writer, clock, idGen, trashDays: config.CS_TRASH_DAYS })
    : undefined
  const deletionService: DeletionService | undefined = writer
    ? {
        trashDocument: (principal, documentId, opts) =>
          trashDocument(
            {
              writer,
              leases,
              searchIndex,
              clock,
              idGen,
              leaseTtlMs: config.CS_JOB_LEASE_MS,
              trashDays: config.CS_TRASH_DAYS,
            },
            { principal, documentId, requestId: opts.requestId, purgeNow: opts.purgeNow },
          ),
        restoreDocument: (principal, documentId, opts) =>
          restoreDocument(
            {
              writer,
              clock,
              idGen,
              trashDays: config.CS_TRASH_DAYS,
              vectorStoreEnabled,
            },
            { principal, documentId, requestId: opts.requestId },
          ),
        purgeDocument: (input) =>
          runDocumentPurge(
            {
              dataRoot: config.CS_DATA_ROOT,
              writer,
              blobs,
              leases,
              clock,
              idGen,
              leaseTtlMs: config.CS_JOB_LEASE_MS,
              blobsLeaseWaitMs: config.CS_BLOBS_LEASE_WAIT_MS,
              searchIndex,
              embedCache,
              hooks: purgeHooks,
              enqueuePurgeCompactInTx: sqliteJobs
                ? (db, sc) => { sqliteJobs.enqueuePurgeCompactInTx(db as never, sc, '{"trigger":"purge"}') }
                : undefined,
            },
            input,
          ),
        runCompact: (opts) =>
          runPurgeCompact({
            dataRoot: config.CS_DATA_ROOT,
            writer,
            clock,
            disk,
            ownerId: opts.ownerId,
            compactJobId: opts.compactJobId,
            waitSeconds: config.CS_PURGE_COMPACT_WAIT_S,
            maxSeconds: config.CS_PURGE_COMPACT_MAX_S,
          }),
        repairTombstones: () => repairTombstonesFile({ dataRoot: config.CS_DATA_ROOT, writer }),
      }
    : undefined

  return {
    config, clock, idGen, catalog, disk, hasher, catalogFiles, jobs, blobs, leases, sqliteJobs, schedules, localPrincipal, getLocalToken, idempotency, sseHub, publishHooks, purgeHooks, publish: publishService, projection: projectionService, shutdownHooks, webStartHooks, ruleTable, usageMeter, gateway, searchIndex, embedCache,
    services: {
      speech: writer && asks && itemDataService && itemCitationService ? createSpeechService({
        gateway, meter:usageMeter, privacy:config.CS_PRIVACY_LEVEL,
        library:{writer, asks, items:itemDataService, citations:itemCitationService},
      }) : undefined,
      firstStart: () => ensureFirstStart({ catalog, clock, idGen }),
      collections: collectionStorage && createCollectionsService(collectionStorage),
      comments: collectionStorage && createCommentsService(collectionStorage),
      retention: {
        sweep: async () => {
          const res = await runRetentionSweep({
            catalog,
            clock,
            backupDir: config.CS_BACKUP_DIR,
            periods: {
              jobDays: config.CS_RETENTION_JOB_DAYS,
              auditDays: config.CS_RETENTION_AUDIT_DAYS,
              preMigrateDays: config.CS_RETENTION_PRE_MIGRATE_DAYS,
              trashDays: config.CS_TRASH_DAYS,
            },
            expireExports: writer ? (cutoffIso) => expireOldExports(writer, cutoffIso) : undefined,
          })
          if (ingestService) await ingestService.reclaimDeadReservations()
          return res
        },
      },
      blobsGc: {
        run: (ownerId: string) => runBlobsGc({
          blobs, leases, clock, ownerId, leaseTtlMs: config.CS_JOB_LEASE_MS, maxWaitMs: config.CS_BLOBS_LEASE_WAIT_MS, dataRoot: config.CS_DATA_ROOT,
          isJobActive: (jobId) => (sqliteJobs ? sqliteJobs.isJobActive(jobId) : false),
          listTombstoneHashes: rawFsBlobs ? () => rawFsBlobs.listTombstoneBlobHashes() : undefined,
          onTombstonesClearedInBatch:
            sqliteJobs && writer
              ? (txDb, clearedIds) => {
                  const db = txDb as Database.Database
                  for (const tmbId of clearedIds) {
                    const row = db
                      .prepare("select workspace_id from tombstone where id = ? limit 1")
                      .get(tmbId) as { readonly workspace_id: Id<"ws"> } | undefined
                    if (row) {
                      sqliteJobs.enqueuePurgeCompactInTx(
                        db,
                        { workspaceId: row.workspace_id, actor: { kind: "system", component: "blobs.gc" }, requestId: tmbId },
                        '{"trigger":"blobs.gc"}',
                      )
                    }
                  }
                }
              : undefined,
          sweepInboxOrphans: ingestService
            ? () => sweepInboxOrphans(config.CS_DATA_ROOT, () => ingestService.store.listLiveInboxIds())
            : undefined,
        }),
      },
      health: () => catalog.health(),
      local: { getPrincipalView: () => localPrincipal.getPrincipalView() },
      jobs: buildJobService({ catalog, writer, clock, idGen }),
      ingest: ingestService,
      publish: publishService,
      projection: projectionService,
      items: itemService,
      itemData: itemDataService,
      itemPlotly: itemPlotlyService,
      itemCitation: itemCitationService,
      itemSource: itemSourceService,
      pageSource: pageSourceService,
      assets: assetsService,
      directExport: directExportService,
      exports: exportsService,
      documents: documentsService,
      deletion: deletionService,
      versions: versionService,
      stage1: stage1Service,
      index: indexService,
      search: searchService,
      usage: usageService,
      asks,
      chat,
      conversations,
      dashboards,
    },
    async close() { for (const hook of shutdownHooks) await hook(); ownedStore?.close() },
  }
}
