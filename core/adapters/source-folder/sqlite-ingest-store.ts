import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { hasEnoughDiskForReservation } from "../../domain/ingest/disk"
import type { InboxState } from "../../domain/ingest/inbox-state"
import type { WorkspaceScope } from "../../application/ports/catalog"
import type { ApprovalStore } from "../../application/ingest/approval"
import {
  type CompleteTxOutcome,
  type CompleteUploadTxParams,
  type CreateUploadSessionTxParams,
  type FinalizePreflightTxParams,
  IngestError,
  type IngestStore,
  type PreflightFinalizeOutcome,
} from "../../application/ingest/inbox"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import {
  appendAuditInDb,
  enqueueJobInDb,
  findDuplicateInDb,
  mapInboxRow,
  queryInFlightReservations,
  type RawInboxRow,
} from "./sqlite-ingest-helpers"
import { buildApprovalStoreSlice, buildMaintenanceSlice, buildSourceStoreSlice } from "./sqlite-ingest-sources"

function resolveBatchId(
  db: Database.Database,
  idGen: IdGen,
  params: { readonly scope: WorkspaceScope; readonly input: CreateUploadSessionTxParams },
): Id<"upb"> {
  const { scope, input } = params
  if (!input.batchId) {
    const created = idGen.next("upb")
    const createdBy = input.userId.length > 0 ? input.userId : null
    db.prepare("insert into upload_batch (workspace_id, id, source_id, state, created_by, created_at) values (?, ?, ?, 'open', ?, ?)")
      .run(scope.workspaceId, created, input.sourceId, createdBy, input.nowIso)
    return created
  }
  const existing = db.prepare("select id from upload_batch where workspace_id = ? and id = ? and state = 'open'")
    .get(scope.workspaceId, input.batchId)
  if (!existing) throw new IngestError({ status: 404, code: "not_found", title: "Upload batch not found" })
  const countRow = db.prepare("select count(*) as c from inbox_item where workspace_id = ? and batch_id = ?")
    .get(scope.workspaceId, input.batchId) as { c: number }
  if (countRow.c >= input.maxFilesPerBatch) {
    throw new IngestError({ status: 422, code: "invalid_parameter", title: "Upload batch file limit exceeded" })
  }
  return input.batchId
}

function markInboxDuplicateInDb(
  db: Database.Database,
  params: { readonly workspaceId: Id<"ws">; readonly inboxItemId: Id<"up">; readonly docId: string | null; readonly sameDoc: boolean; readonly nowIso: string },
): void {
  db.prepare(
    `update inbox_item
     set state = 'duplicate', duplicate_of_document_id = ?, document_id = ?,
         reserved_bytes = 0, written_bytes = 0, updated_at = ?
     where workspace_id = ? and id = ?`,
  ).run(params.sameDoc ? null : params.docId, params.sameDoc ? params.docId : null, params.nowIso, params.workspaceId, params.inboxItemId)
}

async function runCompleteUploadTx(params: {
  readonly db: Database.Database
  readonly idGen: IdGen
  readonly scope: WorkspaceScope
  readonly input: CompleteUploadTxParams
  readonly findDup: IngestStore["findDuplicateBySha256"]
}): Promise<CompleteTxOutcome> {
  const { db, idGen, scope, input, findDup } = params
  const inFlightReserved = queryInFlightReservations(db)
  if (
    !hasEnoughDiskForReservation({
      freeBytes: input.freeBytes,
      inFlightReserved,
      needBytes: input.needBytes,
      minFreeBytes: input.minFreeBytes,
    })
  ) {
    db.prepare(
      `update inbox_item set state = 'rejected', rejection_code = 'disk_full', reject_reason = 'Insufficient disk space',
       reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ?`,
    ).run(input.nowIso, scope.workspaceId, input.inboxItemId)
    return { kind: "disk_full" }
  }

  const dup = await findDup({
    workspaceId: scope.workspaceId, sha256: input.sha256, sourceId: input.sourceId,
    locator: input.locator, excludeInboxId: input.inboxItemId,
  })
  if (dup) {
    const dupDocId = dup.documentId.length > 0 ? dup.documentId : null
    markInboxDuplicateInDb(db, { workspaceId: scope.workspaceId, inboxItemId: input.inboxItemId, docId: dupDocId, sameDoc: dup.sameDocument, nowIso: input.nowIso })
    return { kind: "duplicate", duplicateOfDocumentId: dupDocId ?? undefined, sameDocument: dup.sameDocument }
  }

  db.prepare(
    `update inbox_item set state = 'queued', estimate_json = ?, reserved_bytes = ?, written_bytes = 0, reserved_at = ?, updated_at = ?
     where workspace_id = ? and id = ?`,
  ).run(JSON.stringify(input.estimate), input.needBytes, input.nowIso, input.nowIso, scope.workspaceId, input.inboxItemId)

  const jobId = enqueueJobInDb({
    db, idGen, workspaceId: scope.workspaceId, type: "ingest.preflight", idempotencyKey: `preflight:${input.inboxItemId}`,
    payloadJson: JSON.stringify({ inboxItemId: input.inboxItemId, pageCount: input.pageCount, sandboxLevel: input.sandboxLevel, estimate: input.estimate, autoStart: input.autoStart }),
    nowIso: input.nowIso,
  })
  input.afterEnqueueInTx?.()
  appendAuditInDb({ db, idGen, scope, action: "upload.complete", targetType: "inbox_item", targetId: input.inboxItemId, details: { inboxItemId: input.inboxItemId, jobId }, nowIso: input.nowIso })
  return { kind: "queued", jobId }
}

function upsertDocumentForPreflight(
  db: Database.Database,
  idGen: IdGen,
  params: { readonly scope: WorkspaceScope; readonly sourceId: Id<"src">; readonly locator: string; readonly nowIso: string },
): Id<"doc"> {
  const { scope } = params
  const existing = db.prepare("select id from document where workspace_id = ? and source_id = ? and locator = ?")
    .get(scope.workspaceId, params.sourceId, params.locator) as { id: string } | undefined
  if (existing) return existing.id as Id<"doc">
  const docId = idGen.next("doc")
  const createdBy = scope.actor.kind === "user" ? scope.actor.userId : null
  db.prepare("insert into document (workspace_id, id, source_id, locator, created_by, created_at) values (?, ?, ?, ?, ?, ?)")
    .run(scope.workspaceId, docId, params.sourceId, params.locator, createdBy, params.nowIso)
  return docId
}

function runFinalizePreflightTx(
  db: Database.Database,
  idGen: IdGen,
  params: { readonly scope: WorkspaceScope; readonly input: FinalizePreflightTxParams },
): PreflightFinalizeOutcome {
  const { scope, input } = params
  const existingDup = db
    .prepare(
      `select d.id, d.source_id, d.locator from document_version dv
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where dv.workspace_id = ? and dv.pdf_sha256 = ? and d.deleted_at is null limit 1`,
    )
    .get(scope.workspaceId, input.sha256) as { id: string; source_id: string; locator: string } | undefined
  if (existingDup) {
    const sameDoc = existingDup.source_id === input.sourceId && existingDup.locator === input.locator
    markInboxDuplicateInDb(db, { workspaceId: scope.workspaceId, inboxItemId: input.inboxItemId, docId: existingDup.id, sameDoc, nowIso: input.nowIso })
    return { kind: "duplicate", documentId: existingDup.id as Id<"doc">, inboxState: "duplicate", budgetMicros: null }
  }

  const docId = upsertDocumentForPreflight(db, idGen, { scope, sourceId: input.sourceId, locator: input.locator, nowIso: input.nowIso })
  const nextVer = (db.prepare("select coalesce(max(version_no), 0) + 1 as n from document_version where workspace_id = ? and document_id = ?").get(scope.workspaceId, docId) as { n: number }).n
  const dvId = idGen.next("dv")
  const inboxState: InboxState = input.autoApprove ? "queued" : "needs_approval"
  const budget = input.autoApprove ? input.budgetMicros : null

  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, budget_micros, sandbox_level, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(scope.workspaceId, dvId, docId, nextVer, input.sha256, input.sizeBytes, input.pageCount, input.autoApprove ? "queued" : "received", budget, input.sandboxLevel, input.nowIso)
  db.prepare("update inbox_item set state = ?, document_id = ?, document_version_id = ?, updated_at = ? where workspace_id = ? and id = ?")
    .run(inboxState, docId, dvId, input.nowIso, scope.workspaceId, input.inboxItemId)
  let extractJobId: Id<"job"> | undefined
  if (input.autoApprove) {
    extractJobId = enqueueJobInDb({
      db,
      idGen,
      workspaceId: scope.workspaceId,
      type: "ingest.extract_version",
      idempotencyKey: `extract:${dvId}`,
      payloadJson: JSON.stringify({ documentId: docId, documentVersionId: dvId, inboxItemId: input.inboxItemId }),
      progressJson: JSON.stringify({ documentId: docId, versionId: dvId }),
      budgetMicros: budget,
      nowIso: input.nowIso,
    })
  }
  if (budget !== null) {
    appendAuditInDb({ db, idGen, scope, action: "ingest.auto_approve", targetType: "document_version", targetId: dvId, details: { documentId: docId, documentVersionId: dvId }, nowIso: input.nowIso })
  }
  return { kind: "created", documentId: docId, documentVersionId: dvId, inboxState, budgetMicros: budget, ...(extractJobId ? { extractJobId } : {}) }
}

function buildUploadCrudSlice(writer: CatalogWriter, idGen: IdGen) {
  return {
    getWorkspaceSettingsJson: (wsId: Id<"ws">) =>
      Promise.resolve(writer.readOnly((db) => (db.prepare("select settings_json from workspace where id = ?").get(wsId) as { settings_json: string } | undefined)?.settings_json ?? null)),
    ensureUploadSource: (scope: WorkspaceScope, nowIso: string) =>
      writer.write((db) => {
        const existing = db.prepare("select id from source where workspace_id = ? and kind = 'upload' order by created_at asc limit 1").get(scope.workspaceId) as { id: string } | undefined
        if (existing) return existing.id as Id<"src">
        const id = idGen.next("src")
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?, ?)")
          .run(scope.workspaceId, id, scope.actor.kind === "user" ? scope.actor.userId : null, nowIso)
        return id
      }),
    createUploadSessionInTx: (scope: WorkspaceScope, input: CreateUploadSessionTxParams) =>
      writer.unitOfWork((db) => {
        const batchId = resolveBatchId(db, idGen, { scope, input })
        const id = idGen.next("up")
        db.prepare(
          `insert into inbox_item (workspace_id, id, batch_id, source_id, locator, filename, declared_bytes, declared_sha256, state, expires_at, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, 'receiving', ?, ?, ?)`,
        ).run(scope.workspaceId, id, batchId, input.sourceId, input.locator, input.filename, input.declaredBytes, input.declaredSha256, input.expiresAt, input.nowIso, input.nowIso)
        appendAuditInDb({ db, idGen, scope, action: "upload.create", targetType: "inbox_item", targetId: id, details: { inboxItemId: id, batchId, sourceId: input.sourceId }, nowIso: input.nowIso })
        return Promise.resolve({ id, batchId, expiresAt: input.expiresAt })
      }),
    getInboxItem: (wsId: Id<"ws">, id: Id<"up">) =>
      Promise.resolve(writer.readOnly((db) => { const r = db.prepare("select * from inbox_item where workspace_id = ? and id = ?").get(wsId, id) as RawInboxRow | undefined; return r ? mapInboxRow(r) : null })),
    recordUploadedContentInTx: (scope: WorkspaceScope, p: { readonly id: Id<"up">; readonly sizeBytes: number; readonly sha256: string; readonly nowIso: string }) =>
      writer.unitOfWork((db) => {
        db.prepare("update inbox_item set size_bytes = ?, sha256 = ?, state = 'hashing', updated_at = ? where workspace_id = ? and id = ?").run(p.sizeBytes, p.sha256, p.nowIso, scope.workspaceId, p.id)
        appendAuditInDb({ db, idGen, scope, action: "upload.content", targetType: "inbox_item", targetId: p.id, details: { inboxItemId: p.id }, nowIso: p.nowIso })
        return Promise.resolve()
      }),
    rejectInboxItemInTx: (scope: WorkspaceScope, p: { readonly id: Id<"up">; readonly rejectionCode: string; readonly reason: string; readonly nowIso: string }) =>
      writer.unitOfWork((db) => {
        db.prepare("update inbox_item set state = 'rejected', rejection_code = ?, reject_reason = ?, reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ?")
          .run(p.rejectionCode, p.reason, p.nowIso, scope.workspaceId, p.id)
        return Promise.resolve()
      }),
  }
}

export function createSqliteIngestStore(deps: {
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly idGen: IdGen
}): IngestStore & { readonly approval: ApprovalStore } {
  const { writer, clock, idGen } = deps
  let activeTxDb: Database.Database | null = null
  const store: IngestStore & { readonly approval: ApprovalStore } = {
    ...buildUploadCrudSlice(writer, idGen),
    findDuplicateBySha256: (query) =>
      Promise.resolve(activeTxDb ? findDuplicateInDb(activeTxDb, query) : writer.readOnly((db) => findDuplicateInDb(db, query))),
    completeUploadInTx: (scope, input) =>
      writer.unitOfWork(async (db) => {
        activeTxDb = db
        try { return await runCompleteUploadTx({ db, idGen, scope, input, findDup: (q) => store.findDuplicateBySha256(q) }) }
        finally { activeTxDb = null }
      }),
    finalizePreflightInTx: (scope, input) =>
      writer.unitOfWork((db) => Promise.resolve(runFinalizePreflightTx(db, idGen, { scope, input }))),
    ...buildMaintenanceSlice(writer, clock),
    ...buildSourceStoreSlice({ writer, idGen }),
    approval: buildApprovalStoreSlice({ writer, idGen }),
  }
  return store
}
