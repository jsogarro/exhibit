import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import { sweepTmpJobDirs } from "../dataroot/tmp-sweep"
import { sweepInboxOrphans } from "../ingest/inbox"
import type { BlobStore } from "../ports/blob"
import type { EmbedCache } from "../ports/embed-cache"
import { LeaseHeldError, type LeaseHandle, type LeaseStore } from "../ports/lease"
import type { SearchIndex } from "../ports/search-index"
import type { SqlDbLike, SqlWriterLike } from "./types"

const BACKOFF_INITIAL_MS = 250
const BACKOFF_MAX_MS = 5_000

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function acquireLeaseWaiting(params: {
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly name: string
  readonly ownerId: string
  readonly ttlMs: number
  readonly maxWaitMs: number
  readonly sleep: (ms: number) => Promise<void>
}): Promise<LeaseHandle> {
  const deadlineMs = params.clock.now().getTime() + params.maxWaitMs
  let backoffMs = BACKOFF_INITIAL_MS
  for (;;) {
    const h = await params.leases.acquire(params.name, params.ownerId, params.ttlMs)
    if (h) return h
    const rem = deadlineMs - params.clock.now().getTime()
    if (rem <= 0) throw new LeaseHeldError(params.name)
    await params.sleep(Math.min(rem, backoffMs))
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2)
  }
}

export async function markDocumentTrashedInOwnTx(params: {
  readonly writer: SqlWriterLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly nowIso: string
}): Promise<void> {
  await params.writer.write((db) => {
    const doc = db
      .prepare("select locator, deleted_at from document where workspace_id = ? and id = ?")
      .get(params.workspaceId, params.documentId) as { readonly locator: string; readonly deleted_at: string | null } | undefined
    if (!doc) return
    if (doc.deleted_at === null) {
      db.prepare("update document set deleted_at = ? where workspace_id = ? and id = ?").run(
        params.nowIso,
        params.workspaceId,
        params.documentId,
      )
    }
    const verIds = (
      db
        .prepare("select id from document_version where workspace_id = ? and document_id = ?")
        .all(params.workspaceId, params.documentId) as { readonly id: string }[]
    ).map((r) => r.id)
    const terms = [params.documentId, ...verIds, doc.locator].filter((s) => s.length > 0)
    if (terms.length > 0) {
      const cond = terms.map(() => "instr(payload_json, ?) > 0").join(" or ")
      db.prepare(
        `update job set cancel_requested_at = coalesce(cancel_requested_at, ?), updated_at = ?
         where workspace_id = ? and state in ('queued', 'leased') and type <> 'deletion.purge' and (${cond})`,
      ).run(params.nowIso, params.nowIso, params.workspaceId, ...terms)
    }
  })
}

export async function removeNonCatalogEntries(params: {
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly leaseTtlMs: number
  readonly blobsLeaseWaitMs: number
  readonly searchIndex?: SearchIndex
  readonly embedCache?: EmbedCache
  readonly workspaceId: Id<"ws">
  readonly ownerId: string
  readonly versionIds: readonly Id<"dv">[]
  readonly itemVersionIds: readonly Id<"itv">[]
  readonly sleep: (ms: number) => Promise<void>
}): Promise<void> {
  if (params.searchIndex && (params.itemVersionIds.length > 0 || params.versionIds.length > 0)) {
    const idxLease = await acquireLeaseWaiting({
      leases: params.leases,
      clock: params.clock,
      name: `index:${params.workspaceId}:1`,
      ownerId: params.ownerId,
      ttlMs: params.leaseTtlMs,
      maxWaitMs: params.blobsLeaseWaitMs,
      sleep: params.sleep,
    })
    try {
      await params.searchIndex.ensure()
      if (params.itemVersionIds.length > 0) {
        await params.searchIndex.deleteDocs(params.itemVersionIds)
      }
      if (params.versionIds.length > 0) {
        await params.searchIndex.deletePageSpansByVersions?.(params.workspaceId, params.versionIds)
      }
    } finally {
      await params.leases.release(idxLease.name, idxLease.ownerId, idxLease.epoch)
    }
  }
  if (params.embedCache?.deleteByDocumentVersions && params.versionIds.length > 0) {
    await params.embedCache.deleteByDocumentVersions(params.workspaceId, params.versionIds)
  }
}

export interface PurgeBlobStepParams {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly leaseTtlMs: number
  readonly blobsLeaseWaitMs: number
  readonly enqueuePurgeCompactInTx?: (
    db: SqlDbLike,
    scope: { readonly workspaceId: Id<"ws">; readonly actor: { readonly kind: "system"; readonly component: string }; readonly requestId: string },
  ) => void
  readonly onAfterDeleteBatch?: (info: { readonly batchSize: number; readonly holdMs: number }) => void
  readonly workspaceId: Id<"ws">
  readonly tombstoneId: Id<"tmb">
  readonly ownerId: string
  readonly sleep: (ms: number) => Promise<void>
}

export async function runPurgeBlobStep(params: PurgeBlobStepParams): Promise<{ readonly deleted: number; readonly kept: number }> {
  const pendingHashes = params.writer.readOnly((db) =>
    (
      db
        .prepare("select sha256 from tombstone_blob where workspace_id = ? and tombstone_id = ? order by sha256 asc")
        .all(params.workspaceId, params.tombstoneId) as { readonly sha256: string }[]
    ).map((r) => r.sha256),
  )
  if (pendingHashes.length === 0) return { deleted: 0, kept: 0 }

  const blobsLease = await acquireLeaseWaiting({
    leases: params.leases, clock: params.clock, name: "blobs", ownerId: params.ownerId,
    ttlMs: params.leaseTtlMs, maxWaitMs: params.blobsLeaseWaitMs, sleep: params.sleep,
  })
  let lastRenewMs = params.clock.now().getTime()
  const scope = { workspaceId: params.workspaceId, actor: { kind: "system" as const, component: "deletion.purge" }, requestId: params.tombstoneId }
  try {
    return await params.blobs.deleteUnreferenced(blobsLease, pendingHashes, {
      inBatch: (clearedIds, txDb) => {
        if (clearedIds.length > 0 && txDb && params.enqueuePurgeCompactInTx) {
          params.enqueuePurgeCompactInTx(txDb as SqlDbLike, scope)
        }
      },
      onAfterBatch: (info) => {
        const nowMs = params.clock.now().getTime()
        if (nowMs - lastRenewMs >= Math.floor(params.leaseTtlMs / 3)) {
          lastRenewMs = nowMs
          void params.leases.renew(blobsLease.name, blobsLease.ownerId, blobsLease.epoch, params.leaseTtlMs)
        }
        params.onAfterDeleteBatch?.(info)
      },
    })
  } finally {
    await params.leases.release(blobsLease.name, blobsLease.ownerId, blobsLease.epoch)
  }
}

export async function runIdFreeFileSweeps(dataRoot: string, writer: SqlWriterLike): Promise<void> {
  await sweepInboxOrphans(dataRoot, () =>
    Promise.resolve(
      writer.readOnly(
        (db) =>
          new Set(
            (
              db
                .prepare("select id from inbox_item where state in ('receiving', 'hashing', 'needs_approval', 'queued', 'ingesting')")
                .all() as { readonly id: string }[]
            ).map((r) => r.id),
          ),
      ),
    ),
  )
  await sweepTmpJobDirs({
    rootPath: dataRoot,
    isJobActive: (jobId) =>
      writer.readOnly((db) => {
        const row = db.prepare("select state from job where id = ?").get(jobId) as { readonly state: string } | undefined
        return row?.state === "queued" || row?.state === "leased"
      }),
  })
}
