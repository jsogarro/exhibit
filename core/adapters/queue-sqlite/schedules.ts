import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { nextRunAfter } from "../../domain/schedule"
import { LeaseLostError, type LeaseHandle } from "../../application/ports/lease"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import { maintenanceJobKey, scheduleJobKey } from "./keys"
import { priorityForJobType } from "./retry"

export interface ScheduleRow {
  readonly workspaceId: Id<"ws">
  readonly id: Id<"sch">
  readonly kind: string
  readonly subjectId: string | null
  readonly spec: string
  readonly timezone: string
  readonly nextRunAt: string | null
  readonly lastRunAt: string | null
  readonly lastStatus: string | null
  readonly enabled: boolean
}

export interface NewScheduleInput {
  readonly workspaceId: Id<"ws">
  readonly kind: string
  readonly subjectId?: string | null
  readonly spec: string
  readonly timezone?: string
  readonly nextRunAt: string | null
  readonly enabled?: boolean
}

export interface ScheduleTickResult {
  readonly evaluated: number
  readonly enqueued: number
}

export interface ScheduleStore {
  create(input: NewScheduleInput): Promise<ScheduleRow>
  list(workspaceId: Id<"ws">): Promise<readonly ScheduleRow[]>
  runDue(lease: LeaseHandle, limit?: number): Promise<ScheduleTickResult>
}

interface RawScheduleRow {
  readonly workspace_id: string
  readonly id: string
  readonly kind: string
  readonly subject_id: string | null
  readonly spec: string
  readonly timezone: string
  readonly next_run_at: string | null
  readonly last_run_at: string | null
  readonly last_status: string | null
  readonly enabled: number
}

const MAINTENANCE_KINDS = new Set([
  "retention.sweep",
  "blobs.gc",
  "index.reconcile",
  "upload.gc",
  "backup.run",
])

function mapSchedule(row: RawScheduleRow): ScheduleRow {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    id: row.id as Id<"sch">,
    kind: row.kind,
    subjectId: row.subject_id,
    spec: row.spec,
    timezone: row.timezone,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    enabled: row.enabled === 1,
  }
}

function assertSchedulerLeaseInDb(
  db: Database.Database,
  lease: LeaseHandle,
  nowIso: string,
): void {
  const leaseRow = db
    .prepare("select owner_id, epoch, expires_at from lease where name = ?")
    .get(lease.name) as
    | { readonly owner_id: string; readonly epoch: number; readonly expires_at: string }
    | undefined
  if (
    leaseRow?.epoch !== lease.epoch ||
    leaseRow.owner_id !== lease.ownerId ||
    leaseRow.expires_at <= nowIso
  ) {
    throw new LeaseLostError(lease.name, lease.epoch)
  }
}

function runDueSchedulesInDb(
  db: Database.Database,
  params: { readonly lease: LeaseHandle; readonly limit: number; readonly clock: Clock; readonly idGen: IdGen },
): ScheduleTickResult {
  const now = params.clock.now()
  const nowIso = now.toISOString()
  assertSchedulerLeaseInDb(db, params.lease, nowIso)

  const due = db
    .prepare(
      `select * from schedule
       where enabled = 1 and next_run_at is not null and next_run_at <= ?
       order by next_run_at asc, id asc limit ?`,
    )
    .all(nowIso, params.limit) as RawScheduleRow[]

  let enqueued = 0
  const insertJob = db.prepare(
    `insert or ignore into job (
       workspace_id, id, type, state, priority, run_after, max_attempts,
       idempotency_key, payload_json, created_at, updated_at
     ) values (?, ?, ?, 'queued', ?, ?, 5, ?, ?, ?, ?)`,
  )
  const advanceSchedule = db.prepare(
    "update schedule set next_run_at = ?, last_run_at = ?, last_status = 'enqueued' where workspace_id = ? and id = ?",
  )

  for (const row of due) {
    const dueTime = row.next_run_at ?? nowIso
    const idempotencyKey = MAINTENANCE_KINDS.has(row.kind)
      ? maintenanceJobKey(row.kind, dueTime)
      : scheduleJobKey(row.id, dueTime)
    const payloadJson = JSON.stringify({ scheduleId: row.id, subjectId: row.subject_id, dueAt: dueTime })
    const res = insertJob.run(
      row.workspace_id,
      params.idGen.next("job"),
      row.kind,
      priorityForJobType(row.kind),
      nowIso,
      idempotencyKey,
      payloadJson,
      nowIso,
      nowIso,
    )
    if (res.changes > 0) enqueued += 1

    const nextDate = nextRunAfter(row.spec, row.timezone, now)
    advanceSchedule.run(nextDate ? nextDate.toISOString() : null, nowIso, row.workspace_id, row.id)
  }
  return { evaluated: due.length, enqueued }
}

export interface SqliteScheduleStoreOptions {
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly idGen: IdGen
}

export function createSqliteScheduleStore(options: SqliteScheduleStoreOptions): ScheduleStore {
  const { writer, clock, idGen } = options
  return {
    create: (input) =>
      writer.write((db) => {
        const id = idGen.next("sch")
        db.prepare(
          `insert into schedule (workspace_id, id, kind, subject_id, spec, timezone, next_run_at, enabled)
           values (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(input.workspaceId, id, input.kind, input.subjectId ?? null, input.spec, input.timezone ?? "UTC", input.nextRunAt, input.enabled === false ? 0 : 1)
        const row = db
          .prepare("select * from schedule where workspace_id = ? and id = ?")
          .get(input.workspaceId, id) as RawScheduleRow
        return mapSchedule(row)
      }),
    list: (workspaceId) =>
      Promise.resolve(
        writer.readOnly((db) => {
          const rows = db
            .prepare("select * from schedule where workspace_id = ? order by id asc")
            .all(workspaceId) as RawScheduleRow[]
          return rows.map(mapSchedule)
        }),
      ),
    runDue: (lease, limit = 20) =>
      writer.write((db) => runDueSchedulesInDb(db, { lease, limit, clock, idGen })),
  }
}
