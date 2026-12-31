import type Database from "better-sqlite3"

import type { Id, IdGen } from "../../domain/ids"
import { computeTotalInFlightReserved } from "../../domain/ingest/disk"
import type { InboxState } from "../../domain/ingest/inbox-state"
import type { Actor, WorkspaceScope } from "../../application/ports/catalog"
import type {
  DuplicateMatch,
  DuplicateQuery,
  FolderSourceRecord,
  InboxItemRecord,
} from "../../application/ingest/inbox"

export interface RawInboxRow {
  readonly workspace_id: string; readonly id: string; readonly batch_id: string | null
  readonly source_id: string; readonly locator: string; readonly filename: string
  readonly size_bytes: number | null; readonly declared_bytes: number | null
  readonly sha256: string | null; readonly declared_sha256: string | null
  readonly state: string; readonly rejection_code: string | null
  readonly duplicate_of_document_id: string | null; readonly document_id: string | null
  readonly document_version_id: string | null; readonly estimate_json: string | null
  readonly reserved_bytes: number; readonly written_bytes: number; readonly reserved_at: string | null
  readonly expires_at: string | null; readonly approved_by: string | null; readonly approved_at: string | null
  readonly created_at: string; readonly updated_at: string
}

export interface RawSourceRow {
  readonly workspace_id: string; readonly id: string; readonly kind: string; readonly name: string
  readonly config_json: string; readonly state: string; readonly last_sync_at: string | null
  readonly last_error: string | null; readonly created_at: string
}

function actorIdFor(actor: Actor): string {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

export function appendAuditInDb(params: {
  readonly db: Database.Database
  readonly idGen: IdGen
  readonly scope: WorkspaceScope
  readonly action: string
  readonly targetType: string
  readonly targetId: string
  readonly details: Record<string, unknown>
  readonly nowIso: string
}): void {
  const { db, idGen, scope } = params
  const nextSeq = db
    .prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?")
    .get(scope.workspaceId) as { s: number }
  db.prepare(
    `insert into audit_event (
       workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
  ).run(
    scope.workspaceId, nextSeq.s, idGen.next("aud"), params.nowIso,
    scope.actor.kind, actorIdFor(scope.actor), params.action,
    params.targetType, params.targetId, scope.requestId, JSON.stringify(params.details),
  )
}

export function enqueueJobInDb(params: {
  readonly db: Database.Database
  readonly idGen: IdGen
  readonly workspaceId: Id<"ws">
  readonly type: string
  readonly idempotencyKey: string
  readonly payloadJson: string
  readonly priority?: number
  readonly budgetMicros?: number | null
  readonly progressJson?: string | null
  readonly nowIso: string
}): Id<"job"> {
  const { db, idGen } = params
  const newId = idGen.next("job")
  db.prepare(
    `insert or ignore into job (
       workspace_id, id, type, state, priority, run_after, max_attempts,
       idempotency_key, payload_json, budget_micros, progress_json, created_at, updated_at
     ) values (?, ?, ?, 'queued', ?, ?, 5, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.workspaceId, newId, params.type, params.priority ?? 10, params.nowIso,
    params.idempotencyKey, params.payloadJson, params.budgetMicros ?? null, params.progressJson ?? null, params.nowIso, params.nowIso,
  )
  const row = db
    .prepare("select id from job where workspace_id = ? and type = ? and idempotency_key = ?")
    .get(params.workspaceId, params.type, params.idempotencyKey) as { id: string }
  return row.id as Id<"job">
}

export function mapInboxRow(r: RawInboxRow): InboxItemRecord {
  return {
    workspaceId: r.workspace_id as Id<"ws">, id: r.id as Id<"up">, batchId: r.batch_id as Id<"upb"> | null,
    sourceId: r.source_id as Id<"src">, locator: r.locator, filename: r.filename,
    sizeBytes: r.size_bytes, declaredBytes: r.declared_bytes, sha256: r.sha256,
    declaredSha256: r.declared_sha256, state: r.state as InboxState, rejectionCode: r.rejection_code,
    duplicateOfDocumentId: r.duplicate_of_document_id as Id<"doc"> | null,
    documentId: r.document_id as Id<"doc"> | null, documentVersionId: r.document_version_id as Id<"dv"> | null,
    estimateJson: r.estimate_json, reservedBytes: r.reserved_bytes, writtenBytes: r.written_bytes,
    reservedAt: r.reserved_at, expiresAt: r.expires_at,
    approvedBy: r.approved_by as Id<"usr"> | null, approvedAt: r.approved_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  }
}

export function mapSourceRow(r: RawSourceRow): FolderSourceRecord {
  return {
    workspaceId: r.workspace_id as Id<"ws">, id: r.id as Id<"src">,
    kind: r.kind as FolderSourceRecord["kind"], name: r.name, configJson: r.config_json,
    state: r.state as FolderSourceRecord["state"], lastSyncAt: r.last_sync_at,
    lastError: r.last_error, createdAt: r.created_at,
  }
}

export function findDuplicateInDb(db: Database.Database, query: DuplicateQuery): DuplicateMatch | null {
  const existingDoc = db
    .prepare(
      `select d.id, d.source_id, d.locator
       from document_version dv
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where dv.workspace_id = ? and dv.pdf_sha256 = ? and d.deleted_at is null
       order by (d.source_id = ? and d.locator = ?) desc, d.created_at asc
       limit 1`,
    )
    .get(query.workspaceId, query.sha256, query.sourceId, query.locator) as
    | { id: string; source_id: string; locator: string }
    | undefined
  if (existingDoc) {
    return {
      documentId: existingDoc.id as Id<"doc">,
      sourceId: existingDoc.source_id as Id<"src">,
      locator: existingDoc.locator,
      sameDocument: existingDoc.source_id === query.sourceId && existingDoc.locator === query.locator,
    }
  }
  const inFlight = db
    .prepare(
      `select id, source_id, locator, document_id
       from inbox_item
       where workspace_id = ? and sha256 = ? and id <> ? and state in ('queued', 'ingesting', 'needs_approval')
       limit 1`,
    )
    .get(query.workspaceId, query.sha256, query.excludeInboxId ?? "") as
    | { id: string; source_id: string; locator: string; document_id: string | null }
    | undefined
  if (!inFlight) return null
  return {
    documentId: (inFlight.document_id ?? "") as Id<"doc">,
    sourceId: inFlight.source_id as Id<"src">,
    locator: inFlight.locator,
    sameDocument: inFlight.source_id === query.sourceId && inFlight.locator === query.locator,
  }
}

export function queryInFlightReservations(db: Database.Database): number {
  const rows = db
    .prepare("select reserved_bytes, written_bytes from inbox_item where reserved_bytes > 0")
    .all() as { reserved_bytes: number; written_bytes: number }[]
  return computeTotalInFlightReserved(
    rows.map((r) => ({ reservedBytes: r.reserved_bytes, writtenBytes: r.written_bytes })),
  )
}
