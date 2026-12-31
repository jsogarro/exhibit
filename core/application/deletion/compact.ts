import { existsSync, mkdirSync, statSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { DiskSpace } from "../../domain/disk"
import type { Id } from "../../domain/ids"
import { runVacuumInWorkerThread } from "./compact-worker"
import { acquireMaintenanceFlagInDb, releaseMaintenanceFlagInDb } from "./maintenance"
import type { SqlDbLike, SqlWriterLike } from "./types"

export interface CompactCheckpointSource {
  isJobStoppedAtCheckpoint(jobId: string): boolean
}

export interface RunPurgeCompactDeps {
  readonly dataRoot: string
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly disk: Pick<DiskSpace, "freeBytes">
  readonly ownerId: string
  readonly compactJobId: Id<"job">
  readonly checkpoints?: CompactCheckpointSource
  readonly waitSeconds?: number
  readonly maxSeconds?: number
  readonly checkpointRetryDelayMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly onAfterCoveredSetRead?: () => Promise<void> | void
  readonly onDuringVacuumLockForTest?: () => Promise<void> | void
}

type DeferStatus = "deferred:disk_full" | "deferred:leases_busy"
type CompactOutcomeStatus = "done" | DeferStatus | "purge_residue_pending"

export interface PurgeCompactResult {
  readonly status: CompactOutcomeStatus
  readonly coveredTombstoneIds: readonly Id<"tmb">[]
  readonly checkpointRetries: number
  readonly sqliteTmpDir: string
}

const DEFAULT_WAIT_S = 300
const DEFAULT_MAX_S = 3_600
const DEFERRED_LEASES_BUSY: DeferStatus = "deferred:leases_busy"

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function listEligibleTombstonesInDb(db: SqlDbLike): readonly { readonly workspaceId: Id<"ws">; readonly id: Id<"tmb"> }[] {
  const rows = db
    .prepare(
      `select t.workspace_id, t.id
       from tombstone t
       where t.compaction is not null
         and t.compaction <> 'done'
         and not exists (
           select 1 from tombstone_blob tb
           where tb.workspace_id = t.workspace_id and tb.tombstone_id = t.id
         )
       order by t.deleted_at asc, t.id asc`,
    )
    .all() as { readonly workspace_id: Id<"ws">; readonly id: Id<"tmb"> }[]
  return rows.map((r) => ({ workspaceId: r.workspace_id, id: r.id }))
}

function updateTombstonesOutcomeInDb(
  db: SqlDbLike,
  tombstones: readonly { readonly workspaceId: Id<"ws">; readonly id: Id<"tmb"> }[],
  compaction: CompactOutcomeStatus,
): void {
  if (tombstones.length === 0) return
  if (compaction === "done") {
    const stmt = db.prepare("update tombstone set compaction = 'done' where workspace_id = ? and id = ?")
    for (const t of tombstones) stmt.run(t.workspaceId, t.id)
    return
  }
  const stmt = db.prepare(
    `update tombstone
     set compaction = ?, compaction_deferrals = compaction_deferrals + 1
     where workspace_id = ? and id = ?`,
  )
  for (const t of tombstones) stmt.run(compaction, t.workspaceId, t.id)
}

function listBlockingLeasedJobsInDb(
  db: SqlDbLike,
  compactJobId: Id<"job">,
  checkpoints?: CompactCheckpointSource,
): readonly string[] {
  const rows = db
    .prepare("select id from job where state = 'leased' and id <> ?")
    .all(compactJobId) as { readonly id: string }[]
  return rows.map((r) => r.id).filter((id) => !checkpoints?.isJobStoppedAtCheckpoint(id))
}

async function checkDiskForTargets(
  disk: Pick<DiskSpace, "freeBytes">,
  dataRoot: string,
  targets: readonly { readonly dbPath: string }[],
): Promise<boolean> {
  const freeBytes = await disk.freeBytes(dataRoot)
  for (const target of targets) {
    if (!existsSync(/*turbopackIgnore: true*/ target.dbPath)) continue
    if (freeBytes < 2 * statSync(target.dbPath).size) return false
  }
  return true
}

async function waitForBlockingJobs(params: {
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly compactJobId: Id<"job">
  readonly checkpoints?: CompactCheckpointSource
  readonly waitSeconds: number
  readonly sleep: (ms: number) => Promise<void>
}): Promise<boolean> {
  const deadlineMs = params.clock.now().getTime() + params.waitSeconds * 1000
  for (;;) {
    const blocking = params.writer.readOnly((db) =>
      listBlockingLeasedJobsInDb(db, params.compactJobId, params.checkpoints),
    )
    if (blocking.length === 0) return true
    const remaining = deadlineMs - params.clock.now().getTime()
    if (remaining <= 0) return false
    await params.sleep(Math.min(remaining, 100))
  }
}

async function deferEligible(
  writer: SqlWriterLike,
  status: DeferStatus,
  sqliteTmpDir: string,
): Promise<PurgeCompactResult> {
  const pending = writer.readOnly((db) => listEligibleTombstonesInDb(db))
  await writer.write((db) => {
    updateTombstonesOutcomeInDb(db, pending, status)
  })
  return { status, coveredTombstoneIds: [], checkpointRetries: 0, sqliteTmpDir }
}

async function vacuumSingleTarget(params: {
  readonly deps: RunPurgeCompactDeps
  readonly target: { readonly dbPath: string; readonly kind: "catalog" | "index" | "embed" }
  readonly sqliteTmpDir: string
}): Promise<{ readonly checkpointRetries: number; readonly busy: boolean }> {
  const workerRes = await runVacuumInWorkerThread({
    dbPath: params.target.dbPath,
    kind: params.target.kind,
    sqliteTmpDir: params.sqliteTmpDir,
    checkpointRetryDelayMs: params.deps.checkpointRetryDelayMs ?? 25,
    onLockAcquired: params.target.kind === "catalog" ? params.deps.onDuringVacuumLockForTest : undefined,
  })
  if (!workerRes.ok && !workerRes.busy) {
    throw new Error(workerRes.error ?? `VACUUM failed on ${params.target.dbPath}`)
  }
  return { checkpointRetries: workerRes.checkpointRetries, busy: workerRes.busy }
}

async function vacuumTargets(params: {
  readonly deps: RunPurgeCompactDeps
  readonly targets: readonly { readonly dbPath: string; readonly kind: "catalog" | "index" | "embed" }[]
  readonly sqliteTmpDir: string
}): Promise<{ readonly maxCheckpointRetries: number; readonly anyBusy: boolean }> {
  let maxCheckpointRetries = 0
  let anyBusy = false
  for (const target of params.targets) {
    if (!existsSync(/*turbopackIgnore: true*/ target.dbPath)) continue
    const res = await vacuumSingleTarget({ deps: params.deps, target, sqliteTmpDir: params.sqliteTmpDir })
    maxCheckpointRetries = Math.max(maxCheckpointRetries, res.checkpointRetries)
    anyBusy ||= res.busy
  }
  return { maxCheckpointRetries, anyBusy }
}

export async function runPurgeCompact(deps: RunPurgeCompactDeps): Promise<PurgeCompactResult> {
  const waitSeconds = deps.waitSeconds ?? DEFAULT_WAIT_S
  const maxSeconds = deps.maxSeconds ?? DEFAULT_MAX_S
  const sleep = deps.sleep ?? defaultSleep
  const sqliteTmpDir = path.join(deps.dataRoot, "tmp")
  mkdirSync(sqliteTmpDir, { recursive: true })
  const targets = [
    { dbPath: path.join(deps.dataRoot, "index", "index.db"), kind: "index" as const },
    { dbPath: path.join(deps.dataRoot, "cache", "embeddings.db"), kind: "embed" as const },
    { dbPath: path.join(deps.dataRoot, "catalog.db"), kind: "catalog" as const },
  ]

  // 1. Disk space check (>= 2x each file's size) before acquiring maintenance flag
  if (!(await checkDiskForTargets(deps.disk, deps.dataRoot, targets))) {
    return deferEligible(deps.writer, "deferred:disk_full", sqliteTmpDir)
  }

  // 2. Acquire maintenance flag (never acquires 'blobs' lease; r7#4)
  const acquired = await deps.writer.write((db) =>
    acquireMaintenanceFlagInDb({ db, ownerId: deps.ownerId, nowMs: deps.clock.now().getTime(), maxSeconds }),
  )
  if (!acquired.acquired) {
    return deferEligible(deps.writer, DEFERRED_LEASES_BUSY, sqliteTmpDir)
  }

  try {
    const drained = await waitForBlockingJobs({
      writer: deps.writer,
      clock: deps.clock,
      compactJobId: deps.compactJobId,
      checkpoints: deps.checkpoints,
      waitSeconds,
      sleep,
    })
    if (!drained) return await deferEligible(deps.writer, DEFERRED_LEASES_BUSY, sqliteTmpDir)

    const covered = deps.writer.readOnly((db) => listEligibleTombstonesInDb(db))
    await deps.onAfterCoveredSetRead?.()

    const { maxCheckpointRetries, anyBusy } = await vacuumTargets({ deps, targets, sqliteTmpDir })
    const outcome: CompactOutcomeStatus = anyBusy ? "purge_residue_pending" : "done"
    await deps.writer.write((db) => {
      updateTombstonesOutcomeInDb(db, covered, outcome)
    })
    return {
      status: outcome,
      coveredTombstoneIds: covered.map((t) => t.id),
      checkpointRetries: maxCheckpointRetries,
      sqliteTmpDir,
    }
  } finally {
    await deps.writer.write((db) => {
      releaseMaintenanceFlagInDb(db, deps.ownerId, deps.clock.now().toISOString())
    })
  }
}
