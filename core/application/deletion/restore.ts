import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { SqlDbLike, SqlWriterLike } from "./types"

export interface RestoreDocumentDeps {
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
  readonly trashDays: number
  readonly vectorStoreEnabled: boolean
}

export type RestoreDocumentOutcome =
  | { readonly status: "not_found" }
  | { readonly status: "not_trashed" }
  | { readonly status: "window_expired" }
  | {
      readonly status: "restored"
      readonly documentId: Id<"doc">
      readonly publishedVersionId: Id<"dv"> | null
      readonly enqueuedJobIds: readonly Id<"job">[]
    }

function actorIdFromScope(actor: ReturnType<typeof toWorkspaceScope>["actor"]): string {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

function enqueueRestoreIndexJobs(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly publishedVersionId: Id<"dv">
  readonly auditId: Id<"aud">
  readonly nowIso: string
  readonly vectorStoreEnabled: boolean
}): readonly Id<"job">[] {
  const { db, idGen, workspaceId, documentId, publishedVersionId, auditId, nowIso, vectorStoreEnabled } = params
  const jobTypes = vectorStoreEnabled ? ["index.keyword", "index.vectors"] : ["index.keyword"]
  const ids: Id<"job">[] = []
  for (const type of jobTypes) {
    const jobId = idGen.next("job")
    db.prepare(
      `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, progress_json, created_at, updated_at)
       values (?, ?, ?, 'queued', 15, ?, 5, ?, ?, ?, ?, ?)`,
    ).run(
      workspaceId,
      jobId,
      type,
      nowIso,
      `${type}:${publishedVersionId}:r${auditId}`,
      JSON.stringify({ documentId, documentVersionId: publishedVersionId }),
      JSON.stringify({ documentId, versionId: publishedVersionId }),
      nowIso,
      nowIso,
    )
    ids.push(jobId)
  }
  return ids
}

export function reconcileCorpusStatsInDb(db: SqlDbLike, workspaceId: Id<"ws">, nowIso: string): void {
  const docsCount = (
    db
      .prepare(
        "select count(*) as n from document where workspace_id = ? and published_version_id is not null and deleted_at is null",
      )
      .get(workspaceId) as { n: number }
  ).n
  const chartsCount = (
    db
      .prepare(
        `select count(*) as n from item_version iv
         join document d on d.workspace_id = iv.workspace_id and d.published_version_id = iv.document_version_id
         where iv.workspace_id = ? and iv.status = 'live' and iv.kind = 'chart' and d.deleted_at is null`,
      )
      .get(workspaceId) as { n: number }
  ).n
  const tablesCount = (
    db
      .prepare(
        `select count(*) as n from item_version iv
         join document d on d.workspace_id = iv.workspace_id and d.published_version_id = iv.document_version_id
         where iv.workspace_id = ? and iv.status = 'live' and iv.kind = 'table' and d.deleted_at is null`,
      )
      .get(workspaceId) as { n: number }
  ).n
  db.prepare(
    `insert into corpus_stats (workspace_id, documents, charts, tables, updated_at)
     values (?, ?, ?, ?, ?)
     on conflict (workspace_id) do update set documents = excluded.documents, charts = excluded.charts, tables = excluded.tables, updated_at = excluded.updated_at`,
  ).run(workspaceId, docsCount, chartsCount, tablesCount, nowIso)
}

function recordRestoreAuditInDb(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly nowIso: string
}): Id<"aud"> {
  const auditId = params.idGen.next("aud")
  const nextSeq = (
    params.db
      .prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?")
      .get(params.scope.workspaceId) as { s: number }
  ).s
  params.db
    .prepare(
      `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
       values (?, ?, ?, ?, ?, ?, 'document.restore', 'document', ?, 'ok', ?, ?)`,
    )
    .run(
      params.scope.workspaceId,
      nextSeq,
      auditId,
      params.nowIso,
      params.scope.actor.kind,
      actorIdFromScope(params.scope.actor),
      params.documentId,
      params.scope.requestId,
      JSON.stringify({ documentId: params.documentId }),
    )
  return auditId
}

export async function restoreDocument(
  deps: RestoreDocumentDeps,
  params: {
    readonly principal: Principal
    readonly documentId: Id<"doc">
    readonly requestId: string
  },
): Promise<RestoreDocumentOutcome> {
  const scope = toWorkspaceScope(params.principal, params.requestId)
  const nowMs = deps.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()

  return deps.writer.unitOfWork<RestoreDocumentOutcome>((db) => {
    const doc = db
      .prepare("select id, published_version_id, deleted_at from document where workspace_id = ? and id = ?")
      .get(scope.workspaceId, params.documentId) as
      | { readonly id: Id<"doc">; readonly published_version_id: Id<"dv"> | null; readonly deleted_at: string | null }
      | undefined
    if (!doc) return Promise.resolve({ status: "not_found" as const })
    if (doc.deleted_at === null) return Promise.resolve({ status: "not_trashed" as const })

    const deletedMs = Date.parse(doc.deleted_at)
    if (Number.isFinite(deletedMs) && nowMs - deletedMs > deps.trashDays * 86_400_000) {
      return Promise.resolve({ status: "window_expired" as const })
    }

    db.prepare("update document set deleted_at = null where workspace_id = ? and id = ?").run(
      scope.workspaceId,
      params.documentId,
    )
    const auditId = recordRestoreAuditInDb({ db, idGen: deps.idGen, scope, documentId: params.documentId, nowIso })
    // Re-enqueue index jobs ONLY for the published version, never unpublished/in-flight versions (V5A-15)
    const enqueuedJobIds = doc.published_version_id
      ? enqueueRestoreIndexJobs({
          db,
          idGen: deps.idGen,
          workspaceId: scope.workspaceId,
          documentId: params.documentId,
          publishedVersionId: doc.published_version_id,
          auditId,
          nowIso,
          vectorStoreEnabled: deps.vectorStoreEnabled,
        })
      : []
    reconcileCorpusStatsInDb(db, scope.workspaceId, nowIso)
    return Promise.resolve({
      status: "restored" as const,
      documentId: params.documentId,
      publishedVersionId: doc.published_version_id,
      enqueuedJobIds,
    })
  })
}
