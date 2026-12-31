import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { CatalogStore } from "../ports/catalog"

export const DEFAULT_RETENTION_PERIODS = {
  jobDays: 30,
  auditDays: 400,
  preMigrateDays: 30,
  reservationDays: 7,
  ledgerDays: 400,
  inboxDays: 30,
  keepSupersededBlobs: 3,
  trashDays: 30,
  exportDays: 7,
} as const

export interface RetentionPeriods {
  readonly jobDays?: number
  readonly auditDays?: number
  readonly preMigrateDays?: number
  readonly reservationDays?: number
  readonly ledgerDays?: number
  readonly inboxDays?: number
  readonly keepSupersededBlobs?: number
  readonly trashDays?: number
  readonly exportDays?: number
}

export interface RetentionSweepInput {
  readonly catalog: CatalogStore
  readonly clock: Clock
  readonly backupDir?: string
  readonly periods?: RetentionPeriods
  readonly expireExports?: (cutoffIso: string) => Promise<number>
}

export interface RetentionSweepResult {
  readonly deleted: {
    readonly jobs: number
    readonly jobEvents: number
    readonly idempotencyKeys: number
    readonly auditEvents: number
    readonly preMigrateBackups: number
    readonly reservations?: number
    readonly usageLedger?: number
    readonly inboxItems?: number
    readonly supersededVersionsPruned?: number
    readonly trashPurgesEnqueued?: number
    readonly compactionsReenqueued?: number
    readonly exportsExpired?: number
  }
}

const DAY_MS = 86_400_000

function sweepPreMigrateBackups(backupDir: string | undefined, cutoffMs: number): number {
  if (!backupDir || !existsSync(backupDir)) {
    return 0
  }
  const candidates = readdirSync(backupDir)
    .filter((name) => name.startsWith("pre-migrate-"))
    .map((name) => {
      const fullPath = path.join(backupDir, name)
      const mtimeMs = statSync(fullPath).mtimeMs
      return { name, fullPath, mtimeMs }
    })
    .toSorted((a, b) => b.mtimeMs - a.mtimeMs)

  // Always keep the newest pre-migrate-* backup (spec §6.5, §16)
  if (candidates.length <= 1) {
    return 0
  }
  let removed = 0
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].mtimeMs < cutoffMs) {
      rmSync(candidates[i].fullPath, { force: true })
      removed += 1
    }
  }
  return removed
}

export async function runRetentionSweep(input: RetentionSweepInput): Promise<RetentionSweepResult> {
  const nowMs = input.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()

  const jobDays = input.periods?.jobDays ?? DEFAULT_RETENTION_PERIODS.jobDays
  const auditDays = input.periods?.auditDays ?? DEFAULT_RETENTION_PERIODS.auditDays
  const preMigrateDays = input.periods?.preMigrateDays ?? DEFAULT_RETENTION_PERIODS.preMigrateDays
  const reservationDays = input.periods?.reservationDays ?? DEFAULT_RETENTION_PERIODS.reservationDays
  const ledgerDays = input.periods?.ledgerDays ?? DEFAULT_RETENTION_PERIODS.ledgerDays
  const inboxDays = input.periods?.inboxDays ?? DEFAULT_RETENTION_PERIODS.inboxDays
  const keepSupersededBlobs =
    input.periods?.keepSupersededBlobs ?? DEFAULT_RETENTION_PERIODS.keepSupersededBlobs
  const trashDays = input.periods?.trashDays ?? DEFAULT_RETENTION_PERIODS.trashDays
  const exportDays = input.periods?.exportDays ?? DEFAULT_RETENTION_PERIODS.exportDays

  const jobCutoffIso = new Date(nowMs - jobDays * DAY_MS).toISOString()
  const auditCutoffIso = new Date(nowMs - auditDays * DAY_MS).toISOString()
  const preMigrateCutoffMs = nowMs - preMigrateDays * DAY_MS
  const reservationCutoffIso = new Date(nowMs - reservationDays * DAY_MS).toISOString()
  const ledgerCutoffIso = new Date(nowMs - ledgerDays * DAY_MS).toISOString()
  const inboxCutoffIso = new Date(nowMs - inboxDays * DAY_MS).toISOString()
  const trashCutoffIso = new Date(nowMs - trashDays * DAY_MS).toISOString()
  const exportCutoffIso = new Date(nowMs - exportDays * DAY_MS).toISOString()

  // Each retention class runs in its own transaction
  const reservations = input.catalog.retention.pruneUsageReservations
    ? await input.catalog.retention.pruneUsageReservations(reservationCutoffIso)
    : 0
  const usageLedger = input.catalog.retention.pruneUsageLedger
    ? await input.catalog.retention.pruneUsageLedger(ledgerCutoffIso)
    : 0
  const inboxItems = input.catalog.retention.pruneInboxItems
    ? await input.catalog.retention.pruneInboxItems(inboxCutoffIso)
    : 0
  const supersededVersionsPruned = input.catalog.retention.pruneSupersededVersionBlobs
    ? await input.catalog.retention.pruneSupersededVersionBlobs(keepSupersededBlobs)
    : 0
  const trashPurgesEnqueued = input.catalog.retention.enqueueExpiredTrashPurges
    ? await input.catalog.retention.enqueueExpiredTrashPurges(trashCutoffIso, nowIso)
    : 0
  const compactionsReenqueued = input.catalog.retention.reenqueuePendingCompactions
    ? await input.catalog.retention.reenqueuePendingCompactions(nowIso)
    : 0
  const exportsExpired = input.expireExports ? await input.expireExports(exportCutoffIso) : 0
  const jobResult = await input.catalog.retention.pruneFinishedJobs(jobCutoffIso)
  const idempotencyKeys = await input.catalog.retention.pruneExpiredIdempotencyKeys(nowIso)
  const auditEvents = await input.catalog.retention.pruneAuditEvents(auditCutoffIso)
  const preMigrateBackups = sweepPreMigrateBackups(input.backupDir, preMigrateCutoffMs)

  return {
    deleted: {
      jobs: jobResult.jobs,
      jobEvents: jobResult.jobEvents,
      idempotencyKeys,
      auditEvents,
      preMigrateBackups,
      reservations,
      usageLedger,
      inboxItems,
      supersededVersionsPruned,
      trashPurgesEnqueued,
      compactionsReenqueued,
      exportsExpired,
    },
  }
}
