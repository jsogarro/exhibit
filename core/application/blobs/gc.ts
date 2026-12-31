import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import type { BlobStore } from "../ports/blob"
import { LeaseHeldError, type LeaseHandle, type LeaseStore } from "../ports/lease"
import { sweepTmpJobDirs } from "../dataroot/tmp-sweep"

export interface BlobRefColumn {
  readonly table: string
  readonly column: string
}

/**
 * Authoritative set of live blob-reference columns in 0001_init.sql (spec §6.5, A§4.3, D125).
 * Every column here carries a composite FK (workspace_id, <column>) -> blob (workspace_id, sha256).
 * Note: export rows reference their blob through export.asset_id -> asset.sha256.
 */
export const BLOB_REF_COLUMNS: readonly BlobRefColumn[] = [
  { table: "document_version", column: "pdf_sha256" },
  { table: "document_version", column: "manifest_sha256" },
  { table: "extraction_artifact", column: "blob_sha256" },
  { table: "extraction_artifact", column: "response_sha256" },
  { table: "page", column: "image_sha256" },
  { table: "page", column: "text_sha256" },
  { table: "item_version", column: "crop_sha256" },
  { table: "report_version", column: "pdf_sha256" },
  { table: "asset", column: "sha256" },
] as const

/**
 * Hash columns that do NOT keep a blob alive (no FK to blob; spec §6.5, V48, C08).
 */
export const EXEMPT_BLOB_HASH_COLUMNS: readonly BlobRefColumn[] = [
  { table: "tombstone_blob", column: "sha256" },
  { table: "inbox_item", column: "sha256" },
  { table: "inbox_item", column: "declared_sha256" },
  { table: "tombstone", column: "sha256" },
  { table: "page", column: "render_sha256" },
  { table: "extraction_artifact", column: "render_sha256" },
] as const

export function listBlobRefs(): readonly BlobRefColumn[] {
  return BLOB_REF_COLUMNS
}

export interface RunBlobsGcOptions {
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly ownerId: string
  readonly leaseTtlMs: number
  readonly maxWaitMs: number
  readonly dataRoot: string
  readonly isJobActive: (jobDirName: string) => Promise<boolean> | boolean
  readonly listTombstoneHashes?: () => Promise<readonly string[]>
  readonly onTombstonesClearedInBatch?: (txDb: unknown, clearedTombstoneIds: readonly Id<"tmb">[]) => void
  readonly sweepInboxOrphans?: () => Promise<readonly string[]>
  readonly sleep?: (ms: number) => Promise<void>
}

export interface BlobsGcResult {
  readonly deleted: number
  readonly kept: number
  readonly tmpDirsRemoved: readonly string[]
  readonly inboxOrphansRemoved?: readonly string[]
}

const BACKOFF_INITIAL_MS = 250
const BACKOFF_MAX_MS = 5_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireBlobsLease(options: RunBlobsGcOptions): Promise<LeaseHandle> {
  const sleep = options.sleep ?? defaultSleep
  const deadlineMs = options.clock.now().getTime() + options.maxWaitMs
  let backoffMs = BACKOFF_INITIAL_MS

  for (let attempt = 0; attempt < Number.MAX_SAFE_INTEGER; attempt += 1) {
    // blobs.gc always takes 'blobs', never 'catalog-maintenance' (AC-14 [r7#12], R49)
    const handle = await options.leases.acquire("blobs", options.ownerId, options.leaseTtlMs)
    if (handle) {
      return handle
    }
    const remaining = deadlineMs - options.clock.now().getTime()
    if (remaining <= 0) {
      throw new LeaseHeldError("blobs")
    }
    await sleep(Math.min(remaining, backoffMs))
    backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2)
  }
  throw new LeaseHeldError("blobs")
}

export async function runBlobsGc(options: RunBlobsGcOptions): Promise<BlobsGcResult> {
  const lease = await acquireBlobsLease(options)
  let deleted = 0
  let kept = 0
  let lastRenewMs = options.clock.now().getTime()

  const maybeRenew = async (): Promise<void> => {
    const nowMs = options.clock.now().getTime()
    if (nowMs - lastRenewMs >= Math.floor(options.leaseTtlMs / 3)) {
      await options.leases.renew(lease.name, lease.ownerId, lease.epoch, options.leaseTtlMs)
      lastRenewMs = nowMs
    }
  }

  try {
    // Step 1: drain tombstone_blob hashes first (spec §6.5)
    if (options.listTombstoneHashes) {
      const tombstoneHashes = await options.listTombstoneHashes()
      if (tombstoneHashes.length > 0) {
        const res = await options.blobs.deleteUnreferenced(
          lease,
          tombstoneHashes,
          options.onTombstonesClearedInBatch
            ? {
                inBatch: (clearedIds, txDb) => {
                  if (clearedIds.length > 0) {
                    options.onTombstonesClearedInBatch?.(txDb, clearedIds)
                  }
                },
              }
            : undefined,
        )
        deleted += res.deleted
        kept += res.kept
      }
    }

    await maybeRenew()

    // Step 2: delete every remaining unreferenced blob in batches of <= 100 (no age guard)
    const sweepRes = await options.blobs.deleteUnreferenced(lease)
    deleted += sweepRes.deleted
    kept += sweepRes.kept

    await maybeRenew()

    // Step 3: remove tmp/<job>/ directories for terminal or missing jobs (V3A-23)
    const tmpDirsRemoved = await sweepTmpJobDirs({
      rootPath: options.dataRoot,
      isJobActive: options.isJobActive,
    })

    // Step 4: sweep orphan inbox files so r7#13 drained purges clean inbox/ without upload.gc (V5A-14)
    const inboxOrphansRemoved = options.sweepInboxOrphans ? await options.sweepInboxOrphans() : []

    return { deleted, kept, tmpDirsRemoved, inboxOrphansRemoved }
  } finally {
    await options.leases.release(lease.name, lease.ownerId, lease.epoch)
  }
}
