import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { isMaintenanceActiveInDb } from "../../application/deletion/maintenance"
import { reconcileTerminalAskJobInDb } from "../../application/chat/recovery"
import type { WorkspaceScope } from "../../application/ports/catalog"
import type { JobError, JobEvent, JobRow, NewJob } from "../../application/ports/jobs"
import { mapJob, type RawJobRow } from "../catalog-sqlite/mappers"
import { claimJobWithGateInDb } from "./claim"
import { purgeCompactKey } from "./keys"
import { computeRetryDelayMs, priorityForJobType } from "./retry"

export interface RawJobEventRow {
  readonly workspace_id: string
  readonly job_id: string
  readonly seq: number
  readonly at: string
  readonly stage: string
  readonly detail_json: string
}

export function mapJobEvent(row: RawJobEventRow): JobEvent {
  return {
    workspaceId: row.workspace_id as Id<"ws">,
    jobId: row.job_id as Id<"job">,
    seq: row.seq,
    at: row.at,
    stage: row.stage,
    detailJson: row.detail_json,
  }
}

export function enqueueJobInDb(
  db: Database.Database,
  params: { readonly scope: WorkspaceScope; readonly input: NewJob; readonly clock: Clock; readonly idGen: IdGen },
): { readonly job: JobRow; readonly created: boolean } {
  const { scope, input, clock, idGen } = params
  const nowIso = clock.now().toISOString()
  const id = idGen.next("job")
  const res = db
    .prepare(
      `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts,
         idempotency_key, payload_json, parent_job_id, budget_micros, actor_json, progress_json, created_at, updated_at)
       values (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      scope.workspaceId, id, input.type, input.priority ?? priorityForJobType(input.type),
      input.runAfter ?? nowIso, input.maxAttempts ?? 5, input.idempotencyKey, input.payloadJson,
      input.parentJobId ?? null, input.budgetMicros ?? null, input.actorJson ?? null, input.progressJson ?? null, nowIso, nowIso,
    )
  const row = db
    .prepare("select * from job where workspace_id = ? and type = ? and idempotency_key = ?")
    .get(scope.workspaceId, input.type, input.idempotencyKey) as RawJobRow
  return { job: mapJob(row), created: res.changes > 0 }
}

function nextPurgeCompactCounter(db: Database.Database, workspaceId: Id<"ws">, nowIso: string): number {
  const row = db
    .prepare(
      `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
       values (?, ?, 'counter', 1, '9999-12-31T23:59:59.999Z', ?)
       on conflict (name) do update set epoch = epoch + 1, heartbeat_at = excluded.heartbeat_at
       returning epoch`,
    )
    .get(`counter:${workspaceId}:purge.compact`, workspaceId, nowIso) as { readonly epoch: number }
  return row.epoch
}

export function enqueuePurgeCompactInternal(
  db: Database.Database,
  params: { readonly scope: WorkspaceScope; readonly payloadJson: string; readonly clock: Clock; readonly idGen: IdGen },
): { readonly job: JobRow; readonly created: boolean } {
  const { scope, payloadJson, clock, idGen } = params
  const existing = db
    .prepare("select * from job where workspace_id = ? and type = 'purge.compact' and state = 'queued' order by created_at asc, id asc limit 1")
    .get(scope.workspaceId) as RawJobRow | undefined
  if (existing) return { job: mapJob(existing), created: false }

  const nowIso = clock.now().toISOString()
  const key = purgeCompactKey(nextPurgeCompactCounter(db, scope.workspaceId, nowIso))
  const id = idGen.next("job")
  const res = db
    .prepare(
      `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
       select ?, ?, 'purge.compact', 'queued', ?, ?, 5, ?, ?, ?, ?
       where not exists (select 1 from job where workspace_id = ? and type = 'purge.compact' and state = 'queued')`,
    )
    .run(scope.workspaceId, id, priorityForJobType("purge.compact"), nowIso, key, payloadJson, nowIso, nowIso, scope.workspaceId)

  const row = (
    res.changes > 0
      ? db.prepare("select * from job where workspace_id = ? and id = ?").get(scope.workspaceId, id)
      : db.prepare("select * from job where workspace_id = ? and type = 'purge.compact' and idempotency_key = ?").get(scope.workspaceId, key) ??
        db.prepare("select * from job where workspace_id = ? and type = 'purge.compact' and state = 'queued' limit 1").get(scope.workspaceId)
  ) as RawJobRow
  return { job: mapJob(row), created: res.changes > 0 }
}

export function claimJobInDb(
  db: Database.Database,
  params: {
    readonly workerId: string
    readonly types: readonly string[]
    readonly leaseMs: number
    readonly maxRunningPerWorkspace: number
    readonly maxCompactQueueWaitS?: number
    readonly clock: Clock
  },
): JobRow | null {
  return claimJobWithGateInDb(db, params)
}

function requeueBlobsTimeoutInDb(
  db: Database.Database,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number; readonly errorJson: string; readonly nextRunAfter: string; readonly nowIso: string },
): void {
  db.prepare(
    `update job
     set state = 'queued',
           attempts = attempts - 1,
         error_json = ?, run_after = ?, lease_owner = null, lease_expires_at = null, updated_at = ?
     where id = ? and state = 'leased' and lease_owner = ? and attempts = ?`,
  ).run(params.errorJson, params.nextRunAfter, params.nowIso, params.id, params.workerId, params.attempt)
}

export function failJobInDb(
  db: Database.Database,
  params: { readonly id: Id<"job">; readonly workerId: string; readonly attempt: number; readonly error: JobError; readonly clock: Clock; readonly random: () => number },
): "retry" | "dead" | "failed" {
  const { id, workerId, attempt, error, clock, random } = params
  const row = db
    .prepare("select * from job where id = ? and state = 'leased' and lease_owner = ? and attempts = ?")
    .get(id, workerId, attempt) as RawJobRow | undefined
  if (!row) return "failed"

  const nowMs = clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const errorJson = JSON.stringify(error)

  if (error.code === "blobs_lease_timeout") {
    requeueBlobsTimeoutInDb(db, {
      id, workerId, attempt, errorJson, nextRunAfter: new Date(nowMs + (error.retryAfterMs ?? 0)).toISOString(), nowIso,
    })
    return "retry"
  }
  if (!error.retryable || row.attempts >= row.max_attempts) {
    const terminal = error.retryable ? "dead" : "failed"
    const res = db
      .prepare(
        "update job set state = ?, error_json = ?, lease_owner = null, lease_expires_at = null, updated_at = ?, finished_at = ? where id = ? and state = 'leased' and lease_owner = ? and attempts = ?",
      )
      .run(terminal, errorJson, nowIso, nowIso, id, workerId, attempt)
    if (res.changes > 0 && row.type === "ask.run") {
      reconcileTerminalAskJobInDb(db, {
        workspaceId: row.workspace_id,
        jobId: row.id,
        terminalJobState: terminal,
        nowIso,
        errorCode: error.code,
        errorMessage: error.message,
      })
    }
    return terminal
  }
  const delayMs = error.retryAfterMs ?? computeRetryDelayMs(row.attempts, random)
  db.prepare(
    "update job set state = 'queued', error_json = ?, run_after = ?, lease_owner = null, lease_expires_at = null, updated_at = ? where id = ? and state = 'leased' and lease_owner = ? and attempts = ?",
  ).run(errorJson, new Date(nowMs + delayMs).toISOString(), nowIso, id, workerId, attempt)
  return "retry"
}

const TERMINAL_REAP_INGEST_TYPES = new Set([
  "ingest.extract_version",
  "ingest.extract_pages",
  "ingest.publish_version",
])

function reconcileDeadIngestJobInDb(
  db: Database.Database,
  row: { readonly workspace_id: string; readonly id: string; readonly type: string; readonly payload_json: string },
  nowIso: string,
): void {
  if (!TERMINAL_REAP_INGEST_TYPES.has(row.type)) return
  let parsed: { readonly documentVersionId?: unknown; readonly inboxItemId?: unknown }
  try {
    parsed = JSON.parse(row.payload_json) as { readonly documentVersionId?: unknown; readonly inboxItemId?: unknown }
  } catch {
    return
  }
  const documentVersionId = typeof parsed.documentVersionId === "string" ? parsed.documentVersionId : null
  if (!documentVersionId) return
  const inboxItemId = typeof parsed.inboxItemId === "string" ? parsed.inboxItemId : null

  db.prepare(
    "update document_version set state = 'failed' where workspace_id = ? and id = ? and state not in ('published', 'superseded', 'rejected')",
  ).run(row.workspace_id, documentVersionId)
  db.prepare(
    `update inbox_item
     set state = 'failed', reserved_bytes = 0, written_bytes = 0, updated_at = ?
     where workspace_id = ? and (document_version_id = ? or (? is not null and id = ?))
       and state not in ('ready', 'duplicate', 'canceled', 'rejected')`,
  ).run(nowIso, row.workspace_id, documentVersionId, inboxItemId, inboxItemId)

  const nextSeq = (
    db
      .prepare("select coalesce(max(seq), 0) + 1 as next_seq from job_event where workspace_id = ? and job_id = ?")
      .get(row.workspace_id, row.id) as { readonly next_seq: number }
  ).next_seq
  db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, 'job.dead', ?)").run(
    row.workspace_id,
    row.id,
    nextSeq,
    nowIso,
    JSON.stringify({ jobId: row.id, code: "lease_expired", message: "Job lease expired after max attempts" }),
  )
}

export function reapExpiredInDb(db: Database.Database, clock: Clock): number {
  const nowIso = clock.now().toISOString()
  // Lease expiry is suspended while the compaction maintenance flag is held (spec §6.5, AC-36)
  if (isMaintenanceActiveInDb(db, nowIso)) {
    return 0
  }
  const expired = db
    .prepare("select workspace_id, id, type, payload_json, attempts, max_attempts from job where state = 'leased' and lease_expires_at is not null and lease_expires_at <= ?")
    .all(nowIso) as {
      readonly workspace_id: string
      readonly id: string
      readonly type: string
      readonly payload_json: string
      readonly attempts: number
      readonly max_attempts: number
    }[]

  const deadErr = JSON.stringify({ code: "lease_expired", message: "Job lease expired after max attempts", retryable: true })
  const markDead = db.prepare("update job set state = 'dead', error_json = ?, lease_owner = null, lease_expires_at = null, updated_at = ?, finished_at = ? where workspace_id = ? and id = ? and state = 'leased'")
  const requeue = db.prepare("update job set state = 'queued', run_after = ?, lease_owner = null, lease_expires_at = null, updated_at = ? where workspace_id = ? and id = ? and state = 'leased'")

  let count = 0
  for (const row of expired) {
    if (row.attempts < row.max_attempts) {
      count += requeue.run(nowIso, nowIso, row.workspace_id, row.id).changes
      continue
    }
    const changes = markDead.run(deadErr, nowIso, nowIso, row.workspace_id, row.id).changes
    count += changes
    if (changes === 0) continue
    reconcileDeadIngestJobInDb(db, row, nowIso)
    if (row.type === "ask.run") {
      reconcileTerminalAskJobInDb(db, {
        workspaceId: row.workspace_id,
        jobId: row.id,
        terminalJobState: "dead",
        nowIso,
        errorCode: "lease_expired",
        errorMessage: "Job lease expired after max attempts",
      })
    }
  }
  return count
}
