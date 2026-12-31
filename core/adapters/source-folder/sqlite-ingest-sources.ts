import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { type InboxState, isTerminalInboxState } from "../../domain/ingest/inbox-state"
import type { ApprovalStore, ApprovalTarget } from "../../application/ingest/approval"
import { type ExistingSourceDoc, IngestError, type IngestStore } from "../../application/ingest/inbox"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import { appendAuditInDb, enqueueJobInDb, mapSourceRow, type RawSourceRow } from "./sqlite-ingest-helpers"

const SELECT_SOURCE_SQL = "select * from source where workspace_id = ? and id = ?"

export type SourceStoreSlice = Pick<
  IngestStore,
  | "createSourceInTx"
  | "getSource"
  | "listSources"
  | "updateSourceInTx"
  | "deleteSourceInTx"
  | "enqueueSourceSyncInTx"
  | "listSourceDocuments"
  | "listPurgedSourceTombstones"
  | "moveDocumentLocatorInTx"
  | "markSourceSynced"
>

function buildSourceCrudSlice(deps: { readonly writer: CatalogWriter; readonly idGen: IdGen }): Pick<
  SourceStoreSlice,
  "createSourceInTx" | "getSource" | "listSources" | "updateSourceInTx" | "deleteSourceInTx"
> {
  const { writer, idGen } = deps
  return {
    createSourceInTx(scope, params) {
      return writer.unitOfWork((db) => {
        const id = idGen.next("src")
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_by, created_at) values (?, ?, ?, ?, ?, ?, ?)")
          .run(scope.workspaceId, id, params.kind, params.name, params.configJson, params.userId, params.nowIso)
        appendAuditInDb({ db, idGen, scope, action: "source.create", targetType: "source", targetId: id, details: { sourceId: id }, nowIso: params.nowIso })
        return Promise.resolve(mapSourceRow(db.prepare(SELECT_SOURCE_SQL).get(scope.workspaceId, id) as RawSourceRow))
      })
    },
    getSource: (workspaceId, id) =>
      Promise.resolve(writer.readOnly((db) => { const r = db.prepare(SELECT_SOURCE_SQL).get(workspaceId, id) as RawSourceRow | undefined; return r ? mapSourceRow(r) : null })),
    listSources: (workspaceId) =>
      Promise.resolve(writer.readOnly((db) => (db.prepare("select * from source where workspace_id = ? order by created_at asc, id asc").all(workspaceId) as RawSourceRow[]).map(mapSourceRow))),
    updateSourceInTx(scope, params) {
      return writer.unitOfWork((db) => {
        const existing = db.prepare(SELECT_SOURCE_SQL).get(scope.workspaceId, params.id) as RawSourceRow | undefined
        if (!existing) return Promise.resolve(null)
        db.prepare("update source set name = ?, config_json = ?, state = ? where workspace_id = ? and id = ?")
          .run(params.name ?? existing.name, params.configJson ?? existing.config_json, params.state ?? existing.state, scope.workspaceId, params.id)
        appendAuditInDb({ db, idGen, scope, action: "source.update", targetType: "source", targetId: params.id, details: { sourceId: params.id }, nowIso: params.nowIso })
        return Promise.resolve(mapSourceRow(db.prepare(SELECT_SOURCE_SQL).get(scope.workspaceId, params.id) as RawSourceRow))
      })
    },
    deleteSourceInTx(scope, id, nowIso) {
      return writer.unitOfWork((db) => {
        if (!db.prepare("select id from source where workspace_id = ? and id = ?").get(scope.workspaceId, id)) return Promise.resolve(false)
        db.prepare("delete from source where workspace_id = ? and id = ?").run(scope.workspaceId, id)
        appendAuditInDb({ db, idGen, scope, action: "source.delete", targetType: "source", targetId: id, details: { sourceId: id }, nowIso })
        return Promise.resolve(true)
      })
    },
  }
}

export function buildSourceStoreSlice(deps: { readonly writer: CatalogWriter; readonly idGen: IdGen }): SourceStoreSlice {
  const { writer, idGen } = deps
  return {
    ...buildSourceCrudSlice(deps),
    enqueueSourceSyncInTx(scope, sourceId, nowIso) {
      return writer.unitOfWork((db) => {
        const jobId = enqueueJobInDb({ db, idGen, workspaceId: scope.workspaceId, type: "source.sync", idempotencyKey: `source.sync:${sourceId}:${scope.requestId}`, payloadJson: JSON.stringify({ sourceId }), nowIso })
        appendAuditInDb({ db, idGen, scope, action: "source.sync", targetType: "source", targetId: sourceId, details: { sourceId, jobId }, nowIso })
        return Promise.resolve(jobId)
      })
    },
    listSourceDocuments: (workspaceId, sourceId) =>
      Promise.resolve(
        writer.readOnly((db): readonly ExistingSourceDoc[] => {
          const rows = db
            .prepare(
              `select d.id, d.locator, d.deleted_at,
                 (select dv.pdf_sha256 from document_version dv where dv.workspace_id = d.workspace_id and dv.document_id = d.id order by dv.version_no desc limit 1) as sha256
               from document d where d.workspace_id = ? and d.source_id = ?`,
            )
            .all(workspaceId, sourceId) as { id: string; locator: string; deleted_at: string | null; sha256: string | null }[]
          return rows.map((r) => ({
            documentId: r.id as Id<"doc">,
            locator: r.locator,
            sha256: r.sha256,
            trashed: r.deleted_at !== null,
          }))
        }),
      ),
    listPurgedSourceTombstones: (workspaceId) =>
      Promise.resolve(
        writer.readOnly((db) =>
          (
            db
              .prepare(
                "select locator, sha256 from tombstone where workspace_id = ? and entity_type = 'document' and locator is not null and sha256 is not null",
              )
              .all(workspaceId) as { locator: string; sha256: string }[]
          ).map((r) => ({ locator: r.locator, sha256: r.sha256 })),
        ),
      ),
    moveDocumentLocatorInTx(scope, params) {
      return writer.unitOfWork((db) => {
        db.prepare("update document set locator = ? where workspace_id = ? and id = ? and source_id = ?")
          .run(params.newLocator, scope.workspaceId, params.documentId, params.sourceId)
        appendAuditInDb({ db, idGen, scope, action: "document.move", targetType: "document", targetId: params.documentId, details: { documentId: params.documentId, sourceId: params.sourceId }, nowIso: params.nowIso })
        return Promise.resolve()
      })
    },
    markSourceSynced: (params) =>
      writer.write((db) => {
        db.prepare("update source set last_sync_at = ?, last_error = ?, state = ? where workspace_id = ? and id = ?")
          .run(params.nowIso, params.error, params.error ? "error" : "active", params.workspaceId, params.sourceId)
      }),
  }
}

export function buildMaintenanceSlice(writer: CatalogWriter, clock: Clock): Pick<
  IngestStore,
  "advanceWrittenBytes" | "transitionInboxState" | "reclaimDeadIngestingReservations" | "expireStaleUploadSessions" | "listLiveInboxIds"
> {
  return {
    advanceWrittenBytes: (p) =>
      writer.write((db) => {
        db.prepare("update inbox_item set written_bytes = written_bytes + ?, updated_at = ? where workspace_id = ? and id = ?")
          .run(p.deltaBytes, p.nowIso, p.workspaceId, p.inboxItemId)
      }),
    transitionInboxState: (p) => {
      const nowIso = p.nowIso ?? clock.now().toISOString()
      return writer.write((db) => {
        if (isTerminalInboxState(p.nextState)) {
          db.prepare("update inbox_item set state = ?, rejection_code = coalesce(?, rejection_code), reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ?")
            .run(p.nextState, p.rejectionCode ?? null, nowIso, p.workspaceId, p.inboxItemId)
        } else {
          db.prepare("update inbox_item set state = ?, updated_at = ? where workspace_id = ? and id = ?")
            .run(p.nextState, nowIso, p.workspaceId, p.inboxItemId)
        }
      })
    },
    reclaimDeadIngestingReservations: (nowIso) =>
      writer.write((db) =>
        db.prepare(
          `update inbox_item set reserved_bytes = 0, written_bytes = 0, updated_at = ?
           where state = 'ingesting' and (reserved_bytes > 0 or written_bytes > 0)
             and exists (select 1 from job j where j.workspace_id = inbox_item.workspace_id and j.state = 'dead'
               and (instr(j.payload_json, inbox_item.id) > 0 or (inbox_item.document_version_id is not null and instr(j.payload_json, inbox_item.document_version_id) > 0)))`,
        ).run(nowIso).changes,
      ),
    expireStaleUploadSessions: (nowIso) =>
      writer.write((db) => {
        const rows = db.prepare("select workspace_id, id from inbox_item where state in ('receiving', 'hashing') and expires_at is not null and expires_at <= ?").all(nowIso) as { workspace_id: string; id: string }[]
        const stmt = db.prepare("update inbox_item set state = 'expired', reserved_bytes = 0, written_bytes = 0, updated_at = ? where workspace_id = ? and id = ?")
        for (const r of rows) stmt.run(nowIso, r.workspace_id, r.id)
        return rows.map((r) => r.id as Id<"up">)
      }),
    listLiveInboxIds: () =>
      Promise.resolve(
        writer.readOnly((db) =>
          new Set((db.prepare("select id from inbox_item where state in ('receiving', 'hashing', 'needs_approval', 'queued', 'ingesting')").all() as { id: string }[]).map((r) => r.id)),
        ),
      ),
  }
}

export function buildApprovalStoreSlice(deps: { readonly writer: CatalogWriter; readonly idGen: IdGen }): ApprovalStore {
  const { writer, idGen } = deps
  return {
    getTarget: (workspaceId, documentId, versionId) =>
      Promise.resolve(
        writer.readOnly((db): ApprovalTarget | null => {
          const ver = db.prepare("select id, document_id, state from document_version where workspace_id = ? and document_id = ? and id = ?")
            .get(workspaceId, documentId, versionId) as { id: string; document_id: string; state: string } | undefined
          if (!ver) return null
          const inbox = db.prepare("select id, state, estimate_json from inbox_item where workspace_id = ? and document_version_id = ? order by created_at desc limit 1")
            .get(workspaceId, versionId) as { id: string; state: string; estimate_json: string | null } | undefined
          const est = inbox?.estimate_json ? (JSON.parse(inbox.estimate_json) as { costMicrosHigh?: number; costMicrosLow?: number }) : null
          return {
            documentId: ver.document_id as Id<"doc">,
            versionId: ver.id as Id<"dv">,
            inboxItemId: inbox ? (inbox.id as Id<"up">) : null,
            inboxState: inbox ? (inbox.state as InboxState) : null,
            versionState: ver.state,
            costMicrosHigh: est?.costMicrosHigh ?? 0,
            costMicrosLow: est?.costMicrosLow ?? 0,
          }
        }),
      ),
    approveInTx(scope, params) {
      return writer.unitOfWork((db) => {
        const ver = db
          .prepare("select state, budget_micros from document_version where workspace_id = ? and document_id = ? and id = ?")
          .get(scope.workspaceId, params.documentId, params.versionId) as
          | { state: string; budget_micros: number | null }
          | undefined
        if (!ver) {
          throw new IngestError({ status: 404, code: "not_found", title: "Document version not found" })
        }
        const inbox = db
          .prepare("select id, state from inbox_item where workspace_id = ? and document_version_id = ? order by created_at desc limit 1")
          .get(scope.workspaceId, params.versionId) as { id: string; state: string } | undefined
        if (ver.state === "queued" && (inbox === undefined || inbox.state === "queued")) {
          const existing = db
            .prepare("select id, budget_micros from job where workspace_id = ? and idempotency_key = ? and state = 'queued' and cancel_requested_at is null")
            .get(scope.workspaceId, `extract:${params.versionId}`) as
            | { id: string; budget_micros: number | null }
            | undefined
          if (existing) {
            return Promise.resolve({
              jobId: existing.id as Id<"job">,
              budgetMicros: existing.budget_micros ?? ver.budget_micros ?? params.budgetMicros,
              state: "queued" as const,
            })
          }
        }
        if (ver.state !== "received" || (inbox !== undefined && inbox.state !== "needs_approval")) {
          throw new IngestError({
            status: 409,
            code: "conflict",
            title: "Document version is not awaiting approval",
            detail: "Only versions awaiting approval can be started",
          })
        }
        db.prepare("update document_version set state = 'queued', budget_micros = ? where workspace_id = ? and document_id = ? and id = ?")
          .run(params.budgetMicros, scope.workspaceId, params.documentId, params.versionId)
        const inboxId = inbox ? (inbox.id as Id<"up">) : params.inboxItemId
        if (inboxId) {
          db.prepare("update inbox_item set state = 'queued', approved_by = ?, approved_at = ?, updated_at = ? where workspace_id = ? and id = ?")
            .run(params.approvedBy, params.approvedAt, params.approvedAt, scope.workspaceId, inboxId)
        }
        const jobId = enqueueJobInDb({
          db, idGen, workspaceId: scope.workspaceId, type: "ingest.extract_version",
          idempotencyKey: `extract:${params.versionId}`,
          payloadJson: JSON.stringify({ documentId: params.documentId, documentVersionId: params.versionId, inboxItemId: inboxId }),
          progressJson: JSON.stringify({ documentId: params.documentId, versionId: params.versionId }),
          budgetMicros: params.budgetMicros, nowIso: params.approvedAt,
        })
        appendAuditInDb({
          db, idGen, scope, action: "document_version.approve", targetType: "document_version", targetId: params.versionId,
          details: { documentId: params.documentId, documentVersionId: params.versionId, jobId }, nowIso: params.approvedAt,
        })
        return Promise.resolve({ jobId, budgetMicros: params.budgetMicros, state: "queued" as const })
      })
    },
  }
}
