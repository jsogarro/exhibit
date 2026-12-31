import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { runRetentionSweep } from "../../../core/application/retention/sweep"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("retention.sweep", () => {
  it("AC-128: retention.sweep removes rows past their period and nothing younger", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ret-"))
    const dataRoot = path.join(tmp, "data")
    const backupDir = path.join(tmp, "backups")
    mkdirSync(backupDir, { recursive: true })

    try {
      const baseNow = new Date("2026-12-24T12:00:00.000Z")
      const clock = { now: () => baseNow }
      const idGen = createIdGen(clock, seededEntropy(7))

      const prep = await prepareDataRoot(dataRoot, { clock, idGen, backupDir })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen })
      const db = new BetterSqlite3(prep.catalogPath)

      try {
        const ws = prep.defaultWorkspaceId
        const user = prep.localUserId
        const dayMs = 86_400_000
        const isoAt = (daysAgo: number, extraMs = 0) =>
          new Date(baseNow.getTime() - daysAgo * dayMs + extraMs).toISOString()

        // Jobs: old finished (> 30d), boundary finished (exact 30d), young finished (29d), old queued (never deleted)
        const oldJobId = idGen.next("job")
        const boundaryJobId = idGen.next("job")
        const youngJobId = idGen.next("job")
        const queuedJobId = idGen.next("job")

        const insertJob = db.prepare(
          `insert into job (workspace_id, id, type, state, priority, run_after, idempotency_key, payload_json, created_at, updated_at, finished_at)
           values (?, ?, 'test', ?, 0, ?, ?, '{}', ?, ?, ?)`,
        )
        insertJob.run(ws, oldJobId, "succeeded", isoAt(31), "k-old", isoAt(31), isoAt(31), isoAt(31))
        insertJob.run(ws, boundaryJobId, "succeeded", isoAt(30), "k-boundary", isoAt(30), isoAt(30), isoAt(30))
        insertJob.run(ws, youngJobId, "succeeded", isoAt(29), "k-young", isoAt(29), isoAt(29), isoAt(29))
        insertJob.run(ws, queuedJobId, "queued", isoAt(60), "k-queued", isoAt(60), isoAt(60), null)

        const insertEvent = db.prepare(
          `insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'done', '{}')`,
        )
        insertEvent.run(ws, oldJobId, isoAt(31))
        insertEvent.run(ws, boundaryJobId, isoAt(30))
        insertEvent.run(ws, youngJobId, isoAt(29))

        // Idempotency keys: expired (< now), boundary (== now), future (> now)
        const insertIdem = db.prepare(
          `insert into idempotency_key (workspace_id, principal_id, key, request_hash, state, created_at, expires_at)
           values (?, ?, ?, x'01', 'done', ?, ?)`,
        )
        insertIdem.run(ws, user, "k-expired", isoAt(2), isoAt(0, -1000))
        insertIdem.run(ws, user, "k-boundary", isoAt(1), isoAt(0, 0))
        insertIdem.run(ws, user, "k-fresh", isoAt(0), isoAt(0, 60_000))

        // Audit events: seq 1 old (401d), seq 2 boundary (400d), seq 3 young (10d)
        const insertAudit = db.prepare(
          `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, outcome, details_json)
           values (?, ?, ?, ?, 'user', ?, 'test.action', 'ok', '{}')`,
        )
        insertAudit.run(ws, 1, idGen.next("aud"), isoAt(401), user)
        insertAudit.run(ws, 2, idGen.next("aud"), isoAt(400), user)
        insertAudit.run(ws, 3, idGen.next("aud"), isoAt(10), user)

        // Kept-until-deleted tables: ask, collection, saved_search, unread notification
        const askId = idGen.next("ask")
        db.prepare(
          `insert into ask (workspace_id, id, created_by, principal_json, question, state, created_at)
           values (?, ?, ?, '{}', 'old question', 'completed', ?)`,
        ).run(ws, askId, user, isoAt(500))
        const colId = idGen.next("col")
        db.prepare(
          `insert into collection (workspace_id, id, name, owner_id, created_at, updated_at)
           values (?, ?, 'Old collection', ?, ?, ?)`,
        ).run(ws, colId, user, isoAt(500), isoAt(500))
        const ntfId = idGen.next("ntf")
        db.prepare(
          `insert into notification (workspace_id, id, user_id, kind, payload_json, created_at, read_at)
           values (?, ?, ?, 'alert', '{}', ?, null)`,
        ).run(ws, ntfId, user, isoAt(500))

        // pre-migrate-* backups: 2 old (40d, 35d) + 1 non-pre-migrate file -> oldest old deleted, newest old kept!
        const oldBackup1 = path.join(backupDir, "pre-migrate-0001-to-0002-old1.db")
        const oldBackup2 = path.join(backupDir, "pre-migrate-0001-to-0002-old2.db")
        const unrelatedBackup = path.join(backupDir, "daily-backup.db")
        writeFileSync(oldBackup1, "old1")
        writeFileSync(oldBackup2, "old2")
        writeFileSync(unrelatedBackup, "daily")
        const t40 = new Date(baseNow.getTime() - 40 * dayMs)
        const t35 = new Date(baseNow.getTime() - 35 * dayMs)
        utimesSync(oldBackup1, t40, t40)
        utimesSync(oldBackup2, t35, t35)
        utimesSync(unrelatedBackup, t40, t40)

        const result = await runRetentionSweep({
          catalog: store,
          clock,
          backupDir,
        })

        expect(result.deleted.jobs).toBe(1)
        expect(result.deleted.jobEvents).toBe(1)
        expect(result.deleted.idempotencyKeys).toBe(1)
        expect(result.deleted.auditEvents).toBe(1)
        expect(result.deleted.preMigrateBackups).toBe(1)

        // Exact boundary rows and younger rows remain
        const remainingJobs = (
          db.prepare("select id from job order by id").all() as { id: string }[]
        ).map((r) => r.id)
        expect(remainingJobs).not.toContain(oldJobId)
        expect(remainingJobs).toContain(boundaryJobId)
        expect(remainingJobs).toContain(youngJobId)
        expect(remainingJobs).toContain(queuedJobId)

        const remainingIdem = (
          db.prepare("select key from idempotency_key order by key").all() as { key: string }[]
        ).map((r) => r.key)
        expect(remainingIdem).toEqual(["k-boundary", "k-fresh"])

        const remainingAudit = (
          db.prepare("select seq from audit_event order by seq").all() as { seq: number }[]
        ).map((r) => r.seq)
        expect(remainingAudit).toEqual([2, 3])
        const mark = db
          .prepare("select before_seq from audit_prune_mark where workspace_id = ?")
          .get(ws) as { before_seq: number }
        expect(mark.before_seq).toBe(1)

        // Kept-until-deleted rows untouched
        expect(db.prepare("select count(*) as c from ask").get()).toEqual({ c: 1 })
        expect(db.prepare("select count(*) as c from collection").get()).toEqual({ c: 1 })
        expect(db.prepare("select count(*) as c from notification").get()).toEqual({ c: 1 })

        // Backups: older pre-migrate deleted, newest pre-migrate kept, unrelated kept
        expect(existsSync(oldBackup1)).toBe(false)
        expect(existsSync(oldBackup2)).toBe(true)
        expect(existsSync(unrelatedBackup)).toBe(true)

        // Running sweep again with only 1 pre-migrate backup left keeps it (0 deleted)
        const secondSweep = await runRetentionSweep({ catalog: store, clock, backupDir })
        expect(secondSweep.deleted.preMigrateBackups).toBe(0)
        expect(existsSync(oldBackup2)).toBe(true)
      } finally {
        db.close()
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-128: a class deletes children before parents in its own transaction, and a finished parent with a queued child is skipped while other classes advance", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ret-fk-"))
    const dataRoot = path.join(tmp, "data")
    try {
      const baseNow = new Date("2026-12-24T12:00:00.000Z")
      const clock = { now: () => baseNow }
      const idGen = createIdGen(clock, seededEntropy(13))
      const prep = await prepareDataRoot(dataRoot, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen })
      const db = new BetterSqlite3(prep.catalogPath)

      try {
        const ws = prep.defaultWorkspaceId
        const user = prep.localUserId
        const dayMs = 86_400_000
        const isoAt = (daysAgo: number) => new Date(baseNow.getTime() - daysAgo * dayMs).toISOString()

        const insertJob = db.prepare(
          `insert into job (workspace_id, id, type, state, priority, run_after, idempotency_key, payload_json, parent_job_id, created_at, updated_at, finished_at)
           values (?, ?, 'test', ?, 0, ?, ?, '{}', ?, ?, ?, ?)`,
        )

        // Case 1: finished parent + finished child (both old) -> child deleted first, then parent deleted
        const parentDone = idGen.next("job")
        const childDone = idGen.next("job")
        insertJob.run(ws, parentDone, "succeeded", isoAt(40), "p-done", null, isoAt(40), isoAt(40), isoAt(40))
        insertJob.run(ws, childDone, "succeeded", isoAt(40), "c-done", parentDone, isoAt(40), isoAt(40), isoAt(40))
        db.prepare(
          `insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'done', '{}')`,
        ).run(ws, childDone, isoAt(40))

        // Case 2: finished parent (old) + queued child -> parent must be skipped!
        const parentWithQueuedChild = idGen.next("job")
        const queuedChild = idGen.next("job")
        insertJob.run(ws, parentWithQueuedChild, "succeeded", isoAt(40), "p-live-child", null, isoAt(40), isoAt(40), isoAt(40))
        insertJob.run(ws, queuedChild, "queued", isoAt(1), "c-queued", parentWithQueuedChild, isoAt(1), isoAt(1), null)

        // Case 3: finished job referenced by usage_reservation -> skipped until reservation gone
        const jobWithRes = idGen.next("job")
        insertJob.run(ws, jobWithRes, "succeeded", isoAt(40), "j-res", null, isoAt(40), isoAt(40), isoAt(40))
        db.prepare(
          `insert into usage_reservation (workspace_id, id, job_id, task, micros, state, created_at, expires_at)
           values (?, ?, ?, 'embed', 100, 'held', ?, ?)`,
        ).run(ws, idGen.next("rsv"), jobWithRes, isoAt(1), isoAt(0))

        // Expired idempotency key in another class should still advance
        db.prepare(
          `insert into idempotency_key (workspace_id, principal_id, key, request_hash, state, created_at, expires_at)
           values (?, ?, 'k-old', x'01', 'done', ?, ?)`,
        ).run(ws, user, isoAt(5), isoAt(2))

        const result = await runRetentionSweep({ catalog: store, clock })

        expect(result.deleted.jobs).toBe(2)
        expect(result.deleted.idempotencyKeys).toBe(1)

        const remaining = (
          db.prepare("select id from job").all() as { id: string }[]
        ).map((r) => r.id)
        expect(remaining).not.toContain(parentDone)
        expect(remaining).not.toContain(childDone)
        expect(remaining).toContain(parentWithQueuedChild)
        expect(remaining).toContain(queuedChild)
        expect(remaining).toContain(jobWithRes)
        expect(db.pragma("foreign_key_check")).toEqual([])
      } finally {
        db.close()
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
