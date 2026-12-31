import type { Id } from "../../domain/ids"
import type {
  AuditEventInput,
  BlobMetaInput,
  CollectionRow,
  CommentRow,
  CorpusMeta,
  Cursor,
  DocumentMetadata,
  DocumentRow,
  DocumentVersionRow,
  IdempotencyDoneInput,
  ItemRow,
  ItemVersionRow,
  NewCollection,
  NewComment,
  NewDocument,
  NewDocumentVersion,
  NewItem,
  NewItemVersion,
  NewPage,
  NewSavedSearch,
  NewSource,
  Page,
  PolymorphicParentRef,
  SavedSearchRow,
  SourceRow,
  WorkspaceScope,
} from "./catalog-rows"
import type { JobRow, NewJob } from "./jobs"

export * from "./catalog-rows"

export interface SourceReader {
  get(scope: WorkspaceScope, id: Id<"src">): Promise<SourceRow | null>
  list(scope: WorkspaceScope): Promise<readonly SourceRow[]>
}

export interface SourceRepo extends SourceReader {
  create(scope: WorkspaceScope, input: NewSource): Promise<SourceRow>
}

export interface DocumentReader {
  get(scope: WorkspaceScope, id: Id<"doc">): Promise<DocumentRow | null>
  list(scope: WorkspaceScope, cursor?: Cursor, limit?: number): Promise<Page<DocumentRow>>
}

export interface DocumentRepo extends DocumentReader {
  upsertByLocator(scope: WorkspaceScope, input: NewDocument): Promise<DocumentRow>
  setMetadata(scope: WorkspaceScope, id: Id<"doc">, meta: DocumentMetadata): Promise<void>
  softDelete(scope: WorkspaceScope, id: Id<"doc">, reason: string): Promise<void>
}

export interface VersionRepo {
  create(scope: WorkspaceScope, input: NewDocumentVersion): Promise<DocumentVersionRow>
}

export interface PageRepo {
  upsert(scope: WorkspaceScope, input: NewPage): Promise<void>
}

export interface BlobMetaRepo {
  putMeta(scope: WorkspaceScope, input: BlobMetaInput): Promise<void>
}

export interface ItemReader {
  hydrateLive(
    scope: WorkspaceScope,
    ids: readonly Id<"itv">[],
  ): Promise<{ readonly items: readonly ItemVersionRow[]; readonly dropped: number }>
  listLive(scope: WorkspaceScope, cursor?: Cursor, limit?: number): Promise<Page<ItemVersionRow>>
}

export interface ItemRepo extends ItemReader {
  create(scope: WorkspaceScope, input: NewItem): Promise<ItemRow>
  createVersion(scope: WorkspaceScope, input: NewItemVersion): Promise<ItemVersionRow>
}

export interface CollectionReader {
  get(scope: WorkspaceScope, id: Id<"col">): Promise<CollectionRow | null>
}

export interface CollectionRepo extends CollectionReader {
  create(scope: WorkspaceScope, input: NewCollection): Promise<CollectionRow>
  delete(scope: WorkspaceScope, id: Id<"col">): Promise<void>
}

export interface CommentReader {
  listByTarget(
    scope: WorkspaceScope,
    targetType: CommentRow["targetType"],
    targetId: string,
  ): Promise<readonly CommentRow[]>
}

export interface CommentRepo extends CommentReader {
  create(scope: WorkspaceScope, input: NewComment): Promise<CommentRow>
  softDelete(scope: WorkspaceScope, id: Id<"cmt">): Promise<void>
}

export interface SavedSearchReader {
  get(scope: WorkspaceScope, id: Id<"svs">): Promise<SavedSearchRow | null>
}

export interface SavedSearchRepo extends SavedSearchReader {
  create(scope: WorkspaceScope, input: NewSavedSearch): Promise<SavedSearchRow>
  softDelete(scope: WorkspaceScope, id: Id<"svs">): Promise<void>
}

export interface JobReader {
  get(scope: WorkspaceScope, id: Id<"job">): Promise<JobRow | null>
  list(scope: WorkspaceScope): Promise<readonly JobRow[]>
}

export interface CatalogTx {
  readonly sources: SourceRepo
  readonly documents: DocumentRepo
  readonly versions: VersionRepo
  readonly pages: PageRepo
  readonly blobs: BlobMetaRepo
  readonly items: ItemRepo
  readonly collections: CollectionRepo
  readonly comments: CommentRepo
  readonly savedSearches: SavedSearchRepo
  readonly audit: {
    append(scope: WorkspaceScope, event: AuditEventInput): Promise<void>
  }
  readonly jobs: {
    enqueue(job: NewJob): Promise<{ readonly job: JobRow; readonly created: boolean }>
  }
  readonly idempotency: {
    done(input: IdempotencyDoneInput): Promise<boolean>
  }
  readonly lease: {
    checkEpoch(name: string, expectedEpoch: number): Promise<void>
  }
  readonly polymorphic: {
    onParentDeleted(scope: WorkspaceScope, ref: PolymorphicParentRef): Promise<void>
  }
}

export interface CatalogReader {
  readonly sources: SourceReader
  readonly documents: DocumentReader
  readonly items: ItemReader
  readonly collections: CollectionReader
  readonly comments: CommentReader
  readonly savedSearches: SavedSearchReader
  readonly jobs: JobReader
}

export interface FirstStartResult {
  readonly userId: Id<"usr">
  readonly workspaceId: Id<"ws">
  readonly created: boolean
}

export interface RetentionCatalogPort {
  pruneFinishedJobs(cutoffIso: string): Promise<{ readonly jobs: number; readonly jobEvents: number }>
  pruneExpiredIdempotencyKeys(nowIso: string): Promise<number>
  pruneAuditEvents(cutoffIso: string): Promise<number>
  pruneUsageReservations?(cutoffIso: string): Promise<number>
  pruneUsageLedger?(cutoffIso: string): Promise<number>
  pruneInboxItems?(cutoffIso: string): Promise<number>
  pruneSupersededVersionBlobs?(keepLastCount: number): Promise<number>
  enqueueExpiredTrashPurges?(cutoffIso: string, nowIso: string): Promise<number>
  reenqueuePendingCompactions?(nowIso: string): Promise<number>
}

export interface CatalogStore {
  unitOfWork<T>(scope: WorkspaceScope, fn: (tx: CatalogTx) => Promise<T>): Promise<T>
  readonly read: CatalogReader
  readonly retention: RetentionCatalogPort
  ensureLocalBootstrap(params: {
    readonly createIds: () => { readonly userId: Id<"usr">; readonly workspaceId: Id<"ws"> }
    readonly nowIso: string
  }): Promise<FirstStartResult>
  health(): Promise<{ readonly ok: boolean; readonly schemaVersion: number; readonly corpusId: string }>
  close(): void
}

export interface CatalogInspectResult {
  readonly exists: boolean
  readonly journalMode: "wal" | "delete" | "other" | null
  readonly corpus: CorpusMeta | null
}

export interface CatalogVerifyResult {
  readonly ok: boolean
  readonly integrityErrors: readonly string[]
  readonly foreignKeyErrors: readonly unknown[]
}

export interface RebaselineOptions {
  readonly rootDir: string
  readonly sql: string
  readonly checksum: string
  readonly appliedAt: string
  readonly appVersion: string
}

export interface CatalogFiles {
  inspect(dbPath: string): Promise<CatalogInspectResult>
  verify(dbPath: string): Promise<CatalogVerifyResult>
  vacuumInto(sourceDbPath: string, destPath: string): Promise<void>
  openAt(rootDir: string): Promise<CatalogStore>
  rebaseline(options: RebaselineOptions): Promise<void>
  listReferencedBlobs?(
    dbPath: string,
    refs: readonly { readonly table: string; readonly column: string }[],
  ): Promise<readonly { readonly workspaceId: string; readonly sha256: string; readonly storageKey: string }[]>
}
