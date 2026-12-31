import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { isMaintenanceActiveInDb } from "../../application/deletion/maintenance"
import type { WorkspaceScope } from "../../application/ports/catalog"
import type { JobEvent, JobEventInput, JobQueue, JobResult, JobRow } from "../../application/ports/jobs"
import { CatalogBusyError, type CatalogWriter } from "../catalog-sqlite/writer"
import {
  claimJobInDb,
  enqueueJobInDb,
  enqueuePurgeCompactInternal,
  failJobInDb,
  mapJobEvent,
  reapExpiredInDb,
  type RawJobEventRow,
} from "./queue-ops"

export interface SqliteJobQueueOptions {
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly idGen: IdGen
  readonly defaultLeaseMs?: number
  readonly maxRunningPerWorkspace?: number
  readonly maxCompactQueueWaitS?: number
  readonly random?: () => number
}

export interface SqliteJobQueue extends JobQueue {
  enqueuePurgeCompact(scope: WorkspaceScope, payloadJson: string): Promise<{ readonly job: JobRow; readonly created: boolean }>
  enqueuePurgeCompactInTx(db: Database.Database, scope: WorkspaceScope, payloadJson: string): { readonly job: JobRow; readonly created: boolean }
  release(id: Id<"job">, workerId: string, attempt: number): Promise<boolean>
  emitEvent(scope: WorkspaceScope, id: Id<"job">, input: JobEventInput): Promise<JobEvent>
  isJobActive(jobId: string): Promise<boolean>
}

function heartbeatInDb(
  db: Database.Database,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number; readonly defaultLeaseMs: number; readonly clock: Clock },
): "ok" | "lost" {
  const nowMs = params.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const res = db
    .prepare("update job set lease_expires_at = ?, heartbeat_at = ?, updated_at = ? where id = ? and state = 'leased' and lease_owner = ? and attempts = ?")
    .run(new Date(nowMs + params.defaultLeaseMs).toISOString(), nowIso, nowIso, params.id, params.workerId, params.attempt)
  return res.changes > 0 ? "ok" : "lost"
}

function completeInDb(
  db: Database.Database,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number; readonly result: JobResult; readonly clock: Clock },
): boolean {
  const nowIso = params.clock.now().toISOString()
  return (
    db
      .prepare(
        `update job
         set state = case when cancel_requested_at is not null then 'canceled' else 'succeeded' end,
             result_json = ?, lease_owner = null, lease_expires_at = null, updated_at = ?, finished_at = ?
         where id = ? and state = 'leased' and lease_owner = ? and attempts = ?`,
      )
      .run(JSON.stringify(params.result ?? null), nowIso, nowIso, params.id, params.workerId, params.attempt).changes > 0
  )
}

function releaseInDb(
  db: Database.Database,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number; readonly clock: Clock },
): boolean {
  const nowIso = params.clock.now().toISOString()
  return (
    db
      .prepare("update job set state = 'queued', lease_owner = null, lease_expires_at = null, updated_at = ? where id = ? and state = 'leased' and lease_owner = ? and attempts = ?")
      .run(nowIso, params.id, params.workerId, params.attempt).changes > 0
  )
}

function emitEventInDb(
  db: Database.Database,
  params: { readonly scope: WorkspaceScope; readonly id: Id<"job">; readonly input: JobEventInput; readonly clock: Clock },
): JobEvent {
  const nextSeq = (
    db
      .prepare("select coalesce(max(seq), 0) + 1 as next_seq from job_event where workspace_id = ? and job_id = ?")
      .get(params.scope.workspaceId, params.id) as { readonly next_seq: number }
  ).next_seq
  const at = params.clock.now().toISOString()
  const detailJson = JSON.stringify(params.input.detail ?? {})
  db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, ?, ?)").run(
    params.scope.workspaceId, params.id, nextSeq, at, params.input.stage, detailJson,
  )
  return { workspaceId: params.scope.workspaceId, jobId: params.id, seq: nextSeq, at, stage: params.input.stage, detailJson }
}

export function createSqliteJobQueue(options: SqliteJobQueueOptions): SqliteJobQueue {
  const {
    writer,
    clock,
    idGen,
    defaultLeaseMs = 60_000,
    maxRunningPerWorkspace = 2,
    maxCompactQueueWaitS = 3_600,
    random = Math.random,
  } = options
  return {
    enqueue: (scope, input) => writer.write((db) => enqueueJobInDb(db, { scope, input, clock, idGen })),
    enqueuePurgeCompact: (scope, payloadJson) =>
      writer.write((db) => enqueuePurgeCompactInternal(db, { scope, payloadJson, clock, idGen })),
    enqueuePurgeCompactInTx: (db, scope, payloadJson) =>
      enqueuePurgeCompactInternal(db, { scope, payloadJson, clock, idGen }),
    claim: (workerId, types, leaseMs) =>
      types.length === 0
        ? Promise.resolve(null)
        : writer.write((db) =>
            claimJobInDb(db, {
              workerId,
              types,
              leaseMs,
              maxRunningPerWorkspace,
              maxCompactQueueWaitS,
              clock,
            }),
          ),
    async heartbeat(id, workerId, attempt) {
      try {
        return await writer.write((db) => heartbeatInDb(db, { id, workerId, attempt, defaultLeaseMs, clock }))
      } catch (err) {
        const isBusy =
          err instanceof CatalogBusyError ||
          (err instanceof Error && /busy|locked/i.test(err.message))
        if (!isBusy) throw err
        // While the compaction maintenance flag is held, a busy heartbeat does not mark the lease lost (V3A-21)
        try {
          const maint = writer.readOnly((db) => isMaintenanceActiveInDb(db, clock.now().toISOString()))
          if (maint) return "ok"
        } catch {
          return "ok"
        }
        throw err
      }
    },
    complete(...args: Parameters<JobQueue["complete"]>) {
      const [id, workerId, attempt, result] = args
      return writer.write((db) => completeInDb(db, { id, workerId, attempt, result, clock }))
    },
    release: (id, workerId, attempt) => writer.write((db) => releaseInDb(db, { id, workerId, attempt, clock })),
    fail(...args: Parameters<JobQueue["fail"]>) {
      const [id, workerId, attempt, error] = args
      return writer.write((db) => failJobInDb(db, { id, workerId, attempt, error, clock, random }))
    },
    events: (id, afterSeq) =>
      Promise.resolve(
        writer.readOnly((db) =>
          (db.prepare("select * from job_event where job_id = ? and seq > ? order by seq asc").all(id, afterSeq) as RawJobEventRow[]).map(mapJobEvent),
        ),
      ),
    emitEvent: (scope, id, input) => writer.write((db) => emitEventInDb(db, { scope, id, input, clock })),
    reapExpired: () => writer.write((db) => reapExpiredInDb(db, clock)),
    isJobActive: (jobId) =>
      Promise.resolve(
        writer.readOnly((db) => {
          const row = db.prepare("select state from job where id = ?").get(jobId) as { readonly state: string } | undefined
          return row?.state === "queued" || row?.state === "leased"
        }),
      ),
  }
}
