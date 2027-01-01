import { randomBytes } from "node:crypto"

import type Database from "better-sqlite3"

import type { RetentionCatalogPort } from "../../application/ports/catalog"
import type { CatalogWriter } from "./writer"

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

function generateRetentionJobId(): string {
  const bytes = randomBytes(26)
  let out = "job_"
  for (let i = 0; i < 26; i += 1) {
    out += CROCKFORD[bytes[i] & 31]
  }
  return out
}

function enqueueExpiredTrashPurgesInTx(db: Database.Database, cutoffIso: string, nowIso: string): number {
  const expiredDocs = db
    .prepare(
      `select workspace_id, id from document
       where deleted_at is not null and deleted_at < ?
       order by deleted_at asc, id asc`,
    )
    .all(cutoffIso) as { readonly workspace_id: string; readonly id: string }[]

  let enqueued = 0
  const ins = db.prepare(
    `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
     values (?, ?, 'deletion.purge', 'queued', 5, ?, 5, ?, ?, ?, ?)`,
  )
  for (const doc of expiredDocs) {
    const res = ins.run(
      doc.workspace_id,
      generateRetentionJobId(),
      nowIso,
      `deletion.purge:${doc.id}`,
      JSON.stringify({ documentId: doc.id, deletedBy: null }),
      nowIso,
      nowIso,
    )
    if (res.changes > 0) enqueued += 1
  }
  return enqueued
}

function nextCompactSeqInDb(db: Database.Database, workspaceId: string, nowIso: string): number {
  const existingKeys = db
    .prepare(
      "select idempotency_key from job where workspace_id = ? and type = 'purge.compact' and idempotency_key like 'purge.compact:%'",
    )
    .all(workspaceId) as { readonly idempotency_key: string }[]
  let maxSeen = 0
  for (const row of existingKeys) {
    const n = Number(row.idempotency_key.slice("purge.compact:".length))
    if (Number.isInteger(n) && n > maxSeen) maxSeen = n
  }
  const minNext = maxSeen + 1
  const row = db
    .prepare(
      `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
       values (?, ?, 'counter', ?, '9999-12-31T23:59:59.999Z', ?)
       on conflict (name) do update set
         epoch = max(epoch + 1, excluded.epoch),
         heartbeat_at = excluded.heartbeat_at
       returning epoch`,
    )
    .get(`counter:${workspaceId}:purge.compact`, workspaceId, minNext, nowIso) as { readonly epoch: number }
  return row.epoch
}

function reenqueuePendingCompactionsInTx(db: Database.Database, nowIso: string): number {
  const wsRows = db
    .prepare(
      `select distinct t.workspace_id
       from tombstone t
       where t.compaction is not null
         and t.compaction <> 'done'
         and not exists (
           select 1 from tombstone_blob tb
           where tb.workspace_id = t.workspace_id and tb.tombstone_id = t.id
         )`,
    )
    .all() as { readonly workspace_id: string }[]

  let enqueued = 0
  for (const { workspace_id: wsId } of wsRows) {
    const active = db
      .prepare(
        "select 1 from job where workspace_id = ? and type = 'purge.compact' and state in ('queued', 'leased') limit 1",
      )
      .get(wsId)
    if (active) continue

    // If the most recent purge.compact ended failed or dead, count it in compaction_deferrals (AC-36, D107)
    const lastCompact = db
      .prepare(
        "select state from job where workspace_id = ? and type = 'purge.compact' order by created_at desc, id desc limit 1",
      )
      .get(wsId) as { readonly state: string } | undefined
    if (lastCompact?.state === "dead" || lastCompact?.state === "failed") {
      db.prepare(
        `update tombstone
         set compaction_deferrals = compaction_deferrals + 1
         where workspace_id = ?
           and compaction is not null
           and compaction <> 'done'
           and not exists (
             select 1 from tombstone_blob tb
             where tb.workspace_id = tombstone.workspace_id and tb.tombstone_id = tombstone.id
           )`,
      ).run(wsId)
    }

    const seq = nextCompactSeqInDb(db, wsId, nowIso)
    const res = db
      .prepare(
        `insert or ignore into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
         values (?, ?, 'purge.compact', 'queued', 0, ?, 5, ?, '{"trigger":"retention.sweep"}', ?, ?)`,
      )
      .run(wsId, generateRetentionJobId(), nowIso, `purge.compact:${String(seq)}`, nowIso, nowIso)
    if (res.changes > 0) enqueued += 1
  }
  return enqueued
}

function pruneJobsInTx(db: Database.Database, cutoffIso: string): {
  readonly jobs: number
  readonly jobEvents: number
} {
  let totalJobs = 0
  let totalEvents = 0
  let more = true

  while (more) {
    const deletable = db
      .prepare(
        `select j.workspace_id, j.id from job j
         where j.state in ('succeeded', 'failed', 'dead', 'canceled')
           and j.finished_at is not null
           and j.finished_at < ?
           and not exists (
             select 1 from job c
             where c.workspace_id = j.workspace_id and c.parent_job_id = j.id
           )
           and not exists (
             select 1 from usage_reservation r
             where r.workspace_id = j.workspace_id and r.job_id = j.id
           )
           and not exists (
             select 1 from conversation_turn ct
             where ct.workspace_id = j.workspace_id and ct.job_id = j.id
           )`,
      )
      .all(cutoffIso) as { readonly workspace_id: string; readonly id: string }[]

    if (deletable.length === 0) {
      more = false
      continue
    }

    const delEvents = db.prepare("delete from job_event where workspace_id = ? and job_id = ?")
    const delJob = db.prepare("delete from job where workspace_id = ? and id = ?")
    for (const row of deletable) {
      totalEvents += delEvents.run(row.workspace_id, row.id).changes
      totalJobs += delJob.run(row.workspace_id, row.id).changes
    }
  }

  return { jobs: totalJobs, jobEvents: totalEvents }
}

function pruneAuditInTx(db: Database.Database, cutoffIso: string): number {
  const wsRows = db
    .prepare(
      `select workspace_id, max(seq) as max_seq from audit_event
       where at < ?
       group by workspace_id`,
    )
    .all(cutoffIso) as { readonly workspace_id: string; readonly max_seq: number }[]

  let deleted = 0
  const advanceMark = db.prepare(
    `update audit_prune_mark
     set before_seq = case when before_seq < ? then ? else before_seq end
     where workspace_id = ?`,
  )
  const deleteRows = db.prepare(
    "delete from audit_event where workspace_id = ? and seq <= ? and at < ?",
  )

  for (const row of wsRows) {
    advanceMark.run(row.max_seq, row.max_seq, row.workspace_id)
    deleted += deleteRows.run(row.workspace_id, row.max_seq, cutoffIso).changes
  }
  return deleted
}

function listPrunableSupersededVersions(
  db: Database.Database,
  keepLastCount: number,
): readonly { readonly workspace_id: string; readonly id: string }[] {
  return db
    .prepare(
      `with ranked as (
         select dv.workspace_id, dv.id, dv.document_id,
                row_number() over (
                  partition by dv.workspace_id, dv.document_id
                  order by coalesce(dv.superseded_at, dv.created_at) desc, dv.version_no desc
                ) as rn
         from document_version dv
         where dv.state = 'superseded'
       )
       select r.workspace_id, r.id
       from ranked r
       where r.rn > ?
         and not exists (
           select 1 from item_version iv
           join collection_member cm on cm.workspace_id = iv.workspace_id and cm.pinned_item_version_id = iv.id
           where iv.workspace_id = r.workspace_id and iv.document_version_id = r.id
         )
         and not exists (
           select 1 from item_version iv
           join dashboard_tile dt on dt.workspace_id = iv.workspace_id and dt.pinned_item_version_id = iv.id
           where iv.workspace_id = r.workspace_id and iv.document_version_id = r.id
         )
         and not exists (
           select 1 from item_version iv
           join comment c on c.workspace_id = iv.workspace_id and c.item_version_id = iv.id and c.deleted_at is null
           where iv.workspace_id = r.workspace_id and iv.document_version_id = r.id
         )
         and not exists (
           select 1 from item_version iv
           join report_source rs on rs.workspace_id = iv.workspace_id and rs.item_version_id = iv.id
           where iv.workspace_id = r.workspace_id and iv.document_version_id = r.id
         )
         and (
           exists (select 1 from page p where p.workspace_id = r.workspace_id and p.document_version_id = r.id and (p.image_sha256 is not null or p.text_sha256 is not null))
           or exists (select 1 from item_version iv where iv.workspace_id = r.workspace_id and iv.document_version_id = r.id and iv.crop_sha256 is not null)
           or exists (select 1 from asset a where a.workspace_id = r.workspace_id and a.document_version_id = r.id)
         )`,
    )
    .all(keepLastCount) as { readonly workspace_id: string; readonly id: string }[]
}

function pruneOneSupersededVersionInTx(
  db: Database.Database,
  workspaceId: string,
  versionId: string,
): number {
  const p = db
    .prepare(
      "update page set image_sha256 = null, text_sha256 = null where workspace_id = ? and document_version_id = ?",
    )
    .run(workspaceId, versionId).changes
  const iv = db
    .prepare(
      "update item_version set crop_sha256 = null where workspace_id = ? and document_version_id = ?",
    )
    .run(workspaceId, versionId).changes
  const ast = db
    .prepare(
      `delete from asset
       where workspace_id = ? and document_version_id = ?
         and not exists (
           select 1 from export e where e.workspace_id = asset.workspace_id and e.asset_id = asset.id
         )`,
    )
    .run(workspaceId, versionId).changes
  return p + iv + ast > 0 ? 1 : 0
}

export function buildCatalogRetention(writer: CatalogWriter): RetentionCatalogPort {
  return {
    pruneFinishedJobs: (cutoffIso: string) => writer.write((db) => pruneJobsInTx(db, cutoffIso)),
    pruneExpiredIdempotencyKeys: (nowIso: string) =>
      writer.write(
        (db) => db.prepare("delete from idempotency_key where expires_at < ?").run(nowIso).changes,
      ),
    pruneAuditEvents: (cutoffIso: string) => writer.write((db) => pruneAuditInTx(db, cutoffIso)),
    pruneUsageReservations: (cutoffIso: string) =>
      writer.write(
        (db) =>
          db
            .prepare(
              `delete from usage_reservation
               where state in ('settled', 'released') and created_at < ?
                 and not exists (
                   select 1 from conversation_turn ct
                   where ct.workspace_id = usage_reservation.workspace_id and ct.starting_reservation_id = usage_reservation.id
                 )
                 and not exists (
                   select 1 from conversation_dispatch cd
                   where cd.workspace_id = usage_reservation.workspace_id and cd.reservation_id = usage_reservation.id
                 )
                 and not exists (
                   select 1 from usage_quarantine uq
                   where uq.workspace_id = usage_reservation.workspace_id and uq.reservation_id = usage_reservation.id
                 )`,
            )
            .run(cutoffIso).changes,
      ),
    pruneUsageLedger: (cutoffIso: string) =>
      writer.write(
        (db) => db.prepare("delete from usage_ledger where created_at < ?").run(cutoffIso).changes,
      ),
    pruneInboxItems: (cutoffIso: string) =>
      writer.write(
        (db) =>
          db
            .prepare(
              "delete from inbox_item where state in ('rejected', 'expired') and updated_at < ?",
            )
            .run(cutoffIso).changes,
      ),
    async pruneSupersededVersionBlobs(keepLastCount: number): Promise<number> {
      const targets = writer.readOnly((db) => listPrunableSupersededVersions(db, keepLastCount))
      let pruned = 0
      for (const target of targets) {
        // One transaction per superseded version (panel F16)
        pruned += await writer.write((db) =>
          pruneOneSupersededVersionInTx(db, target.workspace_id, target.id),
        )
      }
      return pruned
    },
    enqueueExpiredTrashPurges: (cutoffIso: string, nowIso: string) =>
      writer.write((db) => enqueueExpiredTrashPurgesInTx(db, cutoffIso, nowIso)),
    reenqueuePendingCompactions: (nowIso: string) =>
      writer.write((db) => reenqueuePendingCompactionsInTx(db, nowIso)),
  }
}
