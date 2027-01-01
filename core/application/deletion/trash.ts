import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { type Principal, toWorkspaceScope } from "../local/principal"
import { LeaseHeldError, type LeaseHandle, type LeaseStore } from "../ports/lease"
import type { SearchIndex } from "../ports/search-index"
import { reconcileCorpusStatsInDb } from "./restore"
import type { SqlDbLike, SqlWriterLike } from "./types"

export interface TrashDocumentDeps {
  readonly writer: SqlWriterLike
  readonly leases: LeaseStore
  readonly searchIndex: SearchIndex
  readonly clock: Clock
  readonly idGen: IdGen
  readonly leaseTtlMs: number
  readonly trashDays: number
  readonly sleep?: (ms: number) => Promise<void>
}

export interface TrashDocumentResult {
  readonly documentId: Id<"doc">
  readonly deletedAt: string
  readonly purgeAt: string
  readonly purgeJobId: Id<"job"> | null
  readonly canceledJobs: number
}

function actorIdFromScope(actor: ReturnType<typeof toWorkspaceScope>["actor"]): string {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

function jsonEscapedInner(raw: string): string {
  const s = JSON.stringify(raw)
  return s.slice(1, -1)
}

async function acquireDocLease(params: {
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly name: string
  readonly ownerId: string
  readonly ttlMs: number
  readonly sleep: (ms: number) => Promise<void>
}): Promise<LeaseHandle> {
  const deadline = params.clock.now().getTime() + 10_000
  for (;;) {
    const h = await params.leases.acquire(params.name, params.ownerId, params.ttlMs)
    if (h) return h
    if (params.clock.now().getTime() >= deadline) throw new LeaseHeldError(params.name)
    await params.sleep(25)
  }
}

function cancelRelatedJobsInDb(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly locator: string
  readonly verRows: readonly { readonly id: Id<"dv">; readonly pdf_sha256: string }[]
  readonly nowIso: string
}): number {
  const rawTerms = [
    params.documentId,
    ...params.verRows.map((v) => v.id),
    params.locator,
    ...params.verRows.map((v) => v.pdf_sha256),
  ].filter((s) => s.length > 0)
  const terms = Array.from(
    new Set(rawTerms.flatMap((t) => { const esc = jsonEscapedInner(t); return esc === t ? [t] : [t, esc] })),
  )
  if (terms.length === 0) return 0
  const cond = terms.map(() => "instr(payload_json, ?) > 0").join(" or ")
  return params.db
    .prepare(
      `update job
       set cancel_requested_at = coalesce(cancel_requested_at, ?), updated_at = ?
       where workspace_id = ? and state in ('queued', 'leased') and type <> 'deletion.purge' and (${cond})`,
    )
    .run(params.nowIso, params.nowIso, params.workspaceId, ...terms).changes
}

function enqueueImmediatePurgeInDb(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly nowIso: string
}): Id<"job"> {
  const idemKey = `deletion.purge:${params.documentId}`
  params.db
    .prepare(
      `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
       values (?, ?, 'deletion.purge', 'queued', 5, ?, 5, ?, ?, ?, ?)`,
    )
    .run(
      params.scope.workspaceId,
      params.idGen.next("job"),
      params.nowIso,
      idemKey,
      JSON.stringify({ documentId: params.documentId, deletedBy: actorIdFromScope(params.scope.actor) }),
      params.nowIso,
      params.nowIso,
    )
  const row = params.db
    .prepare("select id from job where workspace_id = ? and type = 'deletion.purge' and idempotency_key = ?")
    .get(params.scope.workspaceId, idemKey) as { readonly id: Id<"job"> }
  return row.id
}

function recordTrashAuditInDb(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly purgeJobId: Id<"job"> | null
  readonly nowIso: string
}): void {
  const nextSeq = (
    params.db
      .prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?")
      .get(params.scope.workspaceId) as { s: number }
  ).s
  params.db
    .prepare(
      `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
       values (?, ?, ?, ?, ?, ?, 'document.delete', 'document', ?, 'ok', ?, ?)`,
    )
    .run(
      params.scope.workspaceId, nextSeq, params.idGen.next("aud"), params.nowIso,
      params.scope.actor.kind, actorIdFromScope(params.scope.actor),
      params.documentId, params.scope.requestId,
      JSON.stringify({ documentId: params.documentId, ...(params.purgeJobId ? { jobId: params.purgeJobId } : {}) }),
    )
}

function trashDocumentInTx(params: {
  readonly db: SqlDbLike
  readonly deps: TrashDocumentDeps
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly documentId: Id<"doc">
  readonly purgeNow: boolean
  readonly nowIso: string
  readonly purgeAt: string
}): (TrashDocumentResult & { readonly versionIds: readonly Id<"dv">[]; readonly itemVersionIds: readonly Id<"itv">[] }) | null {
  const { db, deps, scope, documentId, purgeNow, nowIso, purgeAt } = params
  const doc = db
    .prepare("select id, locator, deleted_at from document where workspace_id = ? and id = ?")
    .get(scope.workspaceId, documentId) as { readonly id: Id<"doc">; readonly locator: string; readonly deleted_at: string | null } | undefined
  if (!doc) return null

  const effectiveDeletedAt = doc.deleted_at ?? nowIso
  if (doc.deleted_at === null) {
    db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(effectiveDeletedAt, scope.workspaceId, documentId)
  }

  const verRows = db
    .prepare("select id, pdf_sha256 from document_version where workspace_id = ? and document_id = ?")
    .all(scope.workspaceId, documentId) as { readonly id: Id<"dv">; readonly pdf_sha256: string }[]
  const verIds = verRows.map((v) => v.id)
  const itemVersionIds =
    verIds.length > 0
      ? (db.prepare(`select id from item_version where workspace_id = ? and document_version_id in (${verIds.map(() => "?").join(", ")})`).all(scope.workspaceId, ...verIds) as { readonly id: Id<"itv"> }[]).map((r) => r.id)
      : []

  const canceledJobs = cancelRelatedJobsInDb({ db, workspaceId: scope.workspaceId, documentId, locator: doc.locator, verRows, nowIso })
  const purgeJobId = purgeNow ? enqueueImmediatePurgeInDb({ db, idGen: deps.idGen, scope, documentId, nowIso }) : null
  reconcileCorpusStatsInDb(db, scope.workspaceId, nowIso)
  recordTrashAuditInDb({ db, idGen: deps.idGen, scope, documentId, purgeJobId, nowIso })
  return { documentId, deletedAt: effectiveDeletedAt, purgeAt, purgeJobId, canceledJobs, versionIds: verIds, itemVersionIds }
}

export async function trashDocument(
  deps: TrashDocumentDeps,
  params: { readonly principal: Principal; readonly documentId: Id<"doc">; readonly requestId: string; readonly purgeNow?: boolean },
): Promise<TrashDocumentResult | null> {
  const scope = toWorkspaceScope(params.principal, params.requestId)
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const docLease = await acquireDocLease({
    leases: deps.leases, clock: deps.clock, name: `doc:${scope.workspaceId}:${params.documentId}`,
    ownerId: `trash:${params.requestId}`, ttlMs: deps.leaseTtlMs, sleep,
  })
  try {
    const nowMs = deps.clock.now().getTime()
    const nowIso = new Date(nowMs).toISOString()
    const purgeAt = new Date(nowMs + deps.trashDays * 86_400_000).toISOString()
    const txOutcome = await deps.writer.unitOfWork((db) =>
      Promise.resolve(
        trashDocumentInTx({ db, deps, scope, documentId: params.documentId, purgeNow: params.purgeNow === true, nowIso, purgeAt }),
      ),
    )
    if (!txOutcome) return null
    if (txOutcome.itemVersionIds.length > 0 || txOutcome.versionIds.length > 0) {
      await deps.searchIndex.ensure()
      if (txOutcome.itemVersionIds.length > 0) {
        await deps.searchIndex.deleteDocs(txOutcome.itemVersionIds)
      }
      if (txOutcome.versionIds.length > 0) {
        await deps.searchIndex.deletePageSpansByVersions?.(scope.workspaceId, txOutcome.versionIds)
      }
    }
    return {
      documentId: txOutcome.documentId, deletedAt: txOutcome.deletedAt, purgeAt: txOutcome.purgeAt,
      purgeJobId: txOutcome.purgeJobId, canceledJobs: txOutcome.canceledJobs,
    }
  } finally {
    await deps.leases.release(docLease.name, docLease.ownerId, docLease.epoch)
  }
}
