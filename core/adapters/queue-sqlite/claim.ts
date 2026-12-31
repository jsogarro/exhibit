import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { JobRow } from "../../application/ports/jobs"
import { isMaintenanceActiveInDb } from "../../application/deletion/maintenance"
import { mapJob, type RawJobRow } from "../catalog-sqlite/mappers"

export interface ClaimJobParams {
  readonly workerId: string
  readonly types: readonly string[]
  readonly leaseMs: number
  readonly maxRunningPerWorkspace: number
  readonly maxCompactQueueWaitS?: number
  readonly clock: Clock
}

const DEFAULT_MAX_COMPACT_QUEUE_WAIT_S = 3_600

/**
 * Transitions queued jobs whose cancel_requested_at is set straight to canceled (V5A-15).
 */
function cancelRequestedQueuedJobsInDb(db: Database.Database, nowIso: string): void {
  db.prepare(
    `update job
     set state = 'canceled', finished_at = ?, updated_at = ?
     where state = 'queued' and cancel_requested_at is not null`,
  ).run(nowIso, nowIso)
}

/**
 * Compaction-aware claim gate (spec §6.5, D101, D107, V34, V5A-15):
 * 1. While catalog-maintenance flag is active, workers stop claiming jobs.
 * 2. Queued jobs with cancel_requested_at set move straight to canceled.
 * 3. purge.compact is claimed only when no deletion.purge is queued or leased,
 *    UNLESS purge.compact has been queued longer than CS_PURGE_COMPACT_MAX_QUEUE_S (3,600 s),
 *    in which case purge.compact is claimed anyway and deletion.purge waits for it.
 */
function filterTypesForCompactionGate(
  db: Database.Database,
  types: readonly string[],
  starveCutoffIso: string,
): readonly string[] {
  const hasActivePurge = Boolean(
    db
      .prepare("select 1 from job where type = 'deletion.purge' and state in ('queued', 'leased') limit 1")
      .get(),
  )
  const hasStarvedCompact = Boolean(
    db
      .prepare(
        "select 1 from job where type = 'purge.compact' and state = 'queued' and created_at <= ? limit 1",
      )
      .get(starveCutoffIso),
  )

  return types.filter((t) => {
    if (t === "purge.compact" && hasActivePurge && !hasStarvedCompact) return false
    if (t === "deletion.purge" && hasStarvedCompact) return false
    return true
  })
}

export function claimJobWithGateInDb(db: Database.Database, params: ClaimJobParams): JobRow | null {
  const nowMs = params.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  if (isMaintenanceActiveInDb(db, nowIso)) return null

  cancelRequestedQueuedJobsInDb(db, nowIso)
  const maxQueueS = params.maxCompactQueueWaitS ?? DEFAULT_MAX_COMPACT_QUEUE_WAIT_S
  const starveCutoffIso = new Date(nowMs - maxQueueS * 1000).toISOString()
  const effectiveTypes = filterTypesForCompactionGate(db, params.types, starveCutoffIso)
  if (effectiveTypes.length === 0) return null

  const leaseExpiresAt = new Date(nowMs + params.leaseMs).toISOString()
  const placeholders = effectiveTypes.map(() => "?").join(", ")
  const row = db
    .prepare(
      `with running as (
         select workspace_id, count(*) as cnt from job where state = 'leased' group by workspace_id
       )
       update job
       set state = 'leased', lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?, attempts = attempts + 1, updated_at = ?
       where (workspace_id, id) = (
         select j.workspace_id, j.id from job j left join running r on r.workspace_id = j.workspace_id
         where j.state = 'queued' and j.run_after <= ? and j.type in (${placeholders})
           and j.cancel_requested_at is null
           and coalesce(r.cnt, 0) < ?
           and (
             j.type <> 'index.vectors'
             or not exists (
               select 1 from job k
               where k.workspace_id = j.workspace_id
                 and k.type = 'index.keyword'
                 and k.state in ('queued', 'leased')
                 and k.cancel_requested_at is null
                 and (
                   json_extract(j.payload_json, '$.documentVersionId') is null
                   or json_extract(k.payload_json, '$.documentVersionId') is null
                   or json_extract(k.payload_json, '$.documentVersionId') = json_extract(j.payload_json, '$.documentVersionId')
                 )
             )
           )
         order by j.priority desc, coalesce(r.cnt, 0) asc, j.run_after asc, j.id asc
         limit 1
       ) returning *`,
    )
    .get(
      params.workerId,
      leaseExpiresAt,
      nowIso,
      nowIso,
      nowIso,
      ...effectiveTypes,
      params.maxRunningPerWorkspace,
    ) as RawJobRow | undefined
  return row ? mapJob(row) : null
}
