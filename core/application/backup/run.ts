import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import { listBlobRefs } from "../blobs/gc"
import { repairTombstonesFile, tombstonesFilePath } from "../deletion/replay"
import type { SqlWriterLike } from "../deletion/types"
import type { CatalogFiles } from "../ports/catalog"
import { LeaseHeldError, type LeaseHandle, type LeaseStore } from "../ports/lease"

export class BackupBlobMissingError extends Error {
  readonly code = "backup_blob_missing"
  readonly sha256: string

  constructor(sha256: string) {
    super(`Referenced blob missing from source data root: ${sha256}`)
    this.name = "BackupBlobMissingError"
    this.sha256 = sha256
  }
}

export interface RunBackupLeaseCoreDeps {
  readonly dataRoot: string
  readonly writer: SqlWriterLike
  readonly catalogFiles: CatalogFiles
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly leaseTtlMs: number
  readonly maxWaitMs: number
  readonly sleep?: (ms: number) => Promise<void>
}

export interface RunBackupLeaseCoreOptions {
  readonly targetDir: string
  readonly ownerId: string
  readonly onAfterSnapshotBeforeBlobCopy?: () => Promise<void> | void
}

export interface BackupLeaseCoreResult {
  readonly complete: true
  readonly targetDir: string
  readonly copiedBlobs: number
  readonly skippedExistingBlobs: number
  readonly totalReferencedBlobs: number
}

const BACKOFF_INITIAL_MS = 250
const BACKOFF_MAX_MS = 5_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquireBlobsLease(deps: RunBackupLeaseCoreDeps, ownerId: string): Promise<LeaseHandle> {
  const sleep = deps.sleep ?? defaultSleep
  const deadline = deps.clock.now().getTime() + deps.maxWaitMs
  let backoff = BACKOFF_INITIAL_MS
  for (;;) {
    const h = await deps.leases.acquire("blobs", ownerId, deps.leaseTtlMs)
    if (h) return h
    const rem = deadline - deps.clock.now().getTime()
    if (rem <= 0) throw new LeaseHeldError("blobs")
    await sleep(Math.min(rem, backoff))
    backoff = Math.min(BACKOFF_MAX_MS, backoff * 2)
  }
}

function collectReferencedBlobsFromCatalog(
  writer: SqlWriterLike,
): readonly { readonly workspaceId: string; readonly sha256: string; readonly storageKey: string }[] {
  const refs = listBlobRefs()
  return writer.readOnly((db) => {
    const unionParts = refs.map(
      (r) =>
        `select workspace_id, ${r.column} as sha256 from ${r.table} where ${r.column} is not null`,
    )
    const sql = `select distinct b.workspace_id, b.sha256, b.storage_key
      from blob b
      join (${unionParts.join(" union ")}) r
        on r.workspace_id = b.workspace_id and r.sha256 = b.sha256
      order by b.workspace_id asc, b.sha256 asc`
    const rows = db.prepare(sql).all() as {
      readonly workspace_id: string
      readonly sha256: string
      readonly storage_key: string
    }[]
    return rows.map((r) => ({
      workspaceId: r.workspace_id,
      sha256: r.sha256,
      storageKey: r.storage_key,
    }))
  })
}

async function copyReferencedBlobs(params: {
  readonly resolvedRoot: string
  readonly resolvedTarget: string
  readonly referenced: readonly { readonly sha256: string; readonly storageKey: string }[]
  readonly maybeRenew: () => Promise<void>
}): Promise<{ readonly copiedBlobs: number; readonly skippedExistingBlobs: number }> {
  let copiedBlobs = 0
  let skippedExistingBlobs = 0
  for (const item of params.referenced) {
    await params.maybeRenew()
    const srcPath = path.join(params.resolvedRoot, item.storageKey)
    if (!existsSync(srcPath)) {
      throw new BackupBlobMissingError(item.sha256)
    }
    const dstPath = path.join(params.resolvedTarget, item.storageKey)
    if (existsSync(dstPath)) {
      skippedExistingBlobs += 1
      continue
    }
    mkdirSync(path.dirname(dstPath), { recursive: true })
    copyFileSync(srcPath, dstPath)
    copiedBlobs += 1
  }
  return { copiedBlobs, skippedExistingBlobs }
}

function writeBackupArtifacts(params: {
  readonly resolvedRoot: string
  readonly resolvedTarget: string
  readonly nowIso: string
  readonly totalReferencedBlobs: number
  readonly copiedBlobs: number
  readonly skippedExistingBlobs: number
}): void {
  const srcTombstones = tombstonesFilePath(params.resolvedRoot)
  if (existsSync(srcTombstones)) {
    copyFileSync(srcTombstones, path.join(params.resolvedTarget, "tombstones.jsonl"))
  }
  const manifest = {
    schemaVersion: 1,
    createdAt: params.nowIso,
    totalReferencedBlobs: params.totalReferencedBlobs,
    copiedBlobs: params.copiedBlobs,
    skippedExistingBlobs: params.skippedExistingBlobs,
  }
  writeFileSync(path.join(params.resolvedTarget, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  writeFileSync(path.join(params.resolvedTarget, "COMPLETE"), `${params.nowIso}\n`, "utf8")
}

export async function runBackupLeaseCore(
  deps: RunBackupLeaseCoreDeps,
  options: RunBackupLeaseCoreOptions,
): Promise<BackupLeaseCoreResult> {
  const resolvedRoot = path.resolve(deps.dataRoot)
  const resolvedTarget = path.resolve(options.targetDir)
  if (resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error("Backup target directory must be outside CS_DATA_ROOT")
  }
  mkdirSync(resolvedTarget, { recursive: true })

  // Take global 'blobs' lease BEFORE catalog snapshot and hold through blob copy (AC-93 [r7#5b], D126)
  const lease = await acquireBlobsLease(deps, options.ownerId)
  let lastRenewMs = deps.clock.now().getTime()
  const maybeRenew = async (): Promise<void> => {
    const nowMs = deps.clock.now().getTime()
    if (nowMs - lastRenewMs >= Math.floor(deps.leaseTtlMs / 3)) {
      await deps.leases.renew(lease.name, lease.ownerId, lease.epoch, deps.leaseTtlMs)
      lastRenewMs = nowMs
    }
  }

  try {
    repairTombstonesFile({ dataRoot: resolvedRoot, writer: deps.writer })
    const snapshotPath = path.join(resolvedTarget, "catalog.db")
    await deps.catalogFiles.vacuumInto(path.join(resolvedRoot, "catalog.db"), snapshotPath)
    await maybeRenew()

    await options.onAfterSnapshotBeforeBlobCopy?.()

    const referenced = deps.catalogFiles.listReferencedBlobs
      ? await deps.catalogFiles.listReferencedBlobs(snapshotPath, listBlobRefs())
      : collectReferencedBlobsFromCatalog(deps.writer)
    const { copiedBlobs, skippedExistingBlobs } = await copyReferencedBlobs({
      resolvedRoot,
      resolvedTarget,
      referenced,
      maybeRenew,
    })
    writeBackupArtifacts({
      resolvedRoot,
      resolvedTarget,
      nowIso: deps.clock.now().toISOString(),
      totalReferencedBlobs: referenced.length,
      copiedBlobs,
      skippedExistingBlobs,
    })

    return { complete: true, targetDir: resolvedTarget, copiedBlobs, skippedExistingBlobs, totalReferencedBlobs: referenced.length }
  } finally {
    await deps.leases.release(lease.name, lease.ownerId, lease.epoch)
  }
}
