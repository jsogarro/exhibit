import { rmSync } from "node:fs"
import * as path from "node:path"
import { performance } from "node:perf_hooks"

import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import { BLOB_REF_COLUMNS } from "../../application/blobs/gc"
import type { BlobDeleteBatchOptions, BlobDeleteResult } from "../../application/ports/blob"
import { LeaseRequiredError, type LeaseHandle } from "../../application/ports/lease"
import type { CatalogWriter } from "../catalog-sqlite/writer"

export interface DeletedBlobRow {
  readonly workspace_id: string
  readonly sha256: string
  readonly storage_key: string
}

export interface FsBlobStoreHooks {
  readonly afterTmpWriteBeforeRename?: () => Promise<void> | void
  readonly afterRowInsertBeforeRename?: () => Promise<void> | void
  readonly onDeleteBatchTx?: () => void
  readonly beforeUnlink?: (rows: readonly DeletedBlobRow[]) => Promise<void> | void
  readonly afterUnlinkBeforeCommit?: (rows: readonly DeletedBlobRow[]) => Promise<void> | void
}

export function buildNotReferencedPredicate(alias: string): string {
  return BLOB_REF_COLUMNS.map(
    (ref) =>
      `not exists (select 1 from ${ref.table} ref_t where ref_t.workspace_id = ${alias}.workspace_id and ref_t.${ref.column} = ${alias}.sha256)`,
  ).join(" and ")
}

export function assertActiveBlobsLeaseInDb(params: {
  readonly db: Database.Database
  readonly lease: LeaseHandle
  readonly nowIso: string
  readonly operation: string
}): void {
  const { db, lease, nowIso, operation } = params
  if (lease.name !== "blobs" || !lease.ownerId || lease.epoch <= 0) {
    throw new LeaseRequiredError(operation)
  }
  const row = db
    .prepare("select owner_id, epoch, expires_at from lease where name = 'blobs'")
    .get() as
    | { readonly owner_id: string; readonly epoch: number; readonly expires_at: string }
    | undefined
  if (
    row?.owner_id !== lease.ownerId ||
    row.epoch !== lease.epoch ||
    row.expires_at <= nowIso
  ) {
    throw new LeaseRequiredError(operation)
  }
}

function collectClearedTombstones(
  db: Database.Database,
  deletedTbRows: readonly { readonly tombstone_id: Id<"tmb"> }[],
): Id<"tmb">[] {
  const affected = Array.from(new Set(deletedTbRows.map((r) => r.tombstone_id)))
  if (affected.length === 0) return []
  const countRemaining = db.prepare(
    "select count(*) as c from tombstone_blob where tombstone_id = ?",
  )
  const cleared: Id<"tmb">[] = []
  for (const tmbId of affected) {
    const rem = countRemaining.get(tmbId) as { readonly c: number }
    if (rem.c === 0) cleared.push(tmbId)
  }
  return cleared
}

export async function runDeleteBatch(params: {
  readonly dataRoot: string
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly notRefSql: string
  readonly lease: LeaseHandle
  readonly batchHashes: readonly string[]
  readonly batchOpts?: BlobDeleteBatchOptions
  readonly hooks?: FsBlobStoreHooks
}): Promise<BlobDeleteResult> {
  const { dataRoot, writer, clock, notRefSql, lease, batchHashes, batchOpts, hooks } = params
  const txStart = performance.now()
  const result = await writer.write(async (db) => {
    hooks?.onDeleteBatchTx?.()
    assertActiveBlobsLeaseInDb({
      db,
      lease,
      nowIso: clock.now().toISOString(),
      operation: "deleteUnreferenced",
    })

    const placeholders = batchHashes.map(() => "?").join(", ")
    const deletedRows = db
      .prepare(
        `delete from blob
         where sha256 in (${placeholders})
           and ${notRefSql}
         returning workspace_id, sha256, storage_key`,
      )
      .all(...batchHashes) as DeletedBlobRow[]

    const keptRow = db
      .prepare(`select count(*) as c from blob where sha256 in (${placeholders})`)
      .get(...batchHashes) as { readonly c: number }

    const deletedTbRows = db
      .prepare(
        `delete from tombstone_blob
         where sha256 in (${placeholders})
         returning tombstone_id`,
      )
      .all(...batchHashes) as { readonly tombstone_id: Id<"tmb"> }[]

    const clearedTombstoneIds = collectClearedTombstones(db, deletedTbRows)

    // Run inBatch inside the transaction BEFORE unlinking so a throw rolls back rows and files (V5A-17)
    batchOpts?.inBatch?.(clearedTombstoneIds, db)

    await hooks?.beforeUnlink?.(deletedRows)

    // Synchronous unlink inside the write transaction on purpose (D124, AC-16)
    for (const row of deletedRows) {
      rmSync(path.join(dataRoot, row.storage_key), { force: true })
    }

    await hooks?.afterUnlinkBeforeCommit?.(deletedRows)

    return { deleted: deletedRows.length, kept: keptRow.c }
  })
  batchOpts?.onAfterBatch?.({ batchSize: batchHashes.length, holdMs: performance.now() - txStart })
  return result
}
