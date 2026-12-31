import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue } from "../../../core/adapters/queue-sqlite"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import { runPurgeCompact } from "../../../core/application/deletion/compact"
import { getMaintenanceState, isMaintenanceActiveInDb } from "../../../core/application/deletion/maintenance"
import { runRetentionSweep } from "../../../core/application/retention/sweep"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("compact/compact", () => {
  it("AC-36: two purges queued together get one purge.compact that sets both tombstones done", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c1" }
      const t1 = idGen.next("tmb")
      const t2 = idGen.next("tmb")
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), now)
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t2, idGen.next("doc"), now)
      })
      const e1 = await queue.enqueuePurgeCompact(scope, "{}")
      const e2 = await queue.enqueuePurgeCompact(scope, "{}")
      expect(e1.created).toBe(true)
      expect(e2.created).toBe(false)
      expect(e2.job.id).toBe(e1.job.id)

      const claimed = await queue.claim("w1", ["purge.compact"], 60_000)
      const res = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed).id}:1`, compactJobId: must(claimed).id,
      })
      expect(res.status).toBe("done")
      expect(res.coveredTombstoneIds).toEqual(expect.arrayContaining([t1, t2]))
    } finally {
      store.close()
    }
  })

  it("AC-36: a held read transaction makes the checkpoint report busy, the tombstone shows purge_residue_pending, and it reaches done after the reader closes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    const readerConn = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
    try {
      const wsId = prepared.defaultWorkspaceId
      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })
      // Hold an open read transaction while a write occurs so WAL cannot truncate
      readerConn.exec("BEGIN")
      readerConn.prepare("select count(*) from tombstone").get()
      await store.writer.write((db) => {
        db.prepare("update corpus set schema_version = schema_version where singleton = 1").run()
      })

      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c2" }
      await queue.enqueuePurgeCompact(scope, "{}")
      const claimed = await queue.claim("w1", ["purge.compact"], 60_000)

      const res1 = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed).id}:1`, compactJobId: must(claimed).id,
        checkpointRetryDelayMs: 5,
      })
      expect(res1.status).toBe("purge_residue_pending")
      expect(res1.checkpointRetries).toBe(5)

      const mid = store.writer.readOnly((db) =>
        db.prepare("select compaction, compaction_deferrals from tombstone where workspace_id = ? and id = ?").get(wsId, t1) as { compaction: string; compaction_deferrals: number },
      )
      expect(mid.compaction).toBe("purge_residue_pending")
      expect(mid.compaction_deferrals).toBe(1)

      // Close blocking reader -> next compaction reaches done
      readerConn.exec("COMMIT")
      readerConn.close()

      const res2 = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed).id}:2`, compactJobId: must(claimed).id,
        checkpointRetryDelayMs: 5,
      })
      expect(res2.status).toBe("done")
      const done = store.writer.readOnly((db) =>
        db.prepare("select compaction from tombstone where workspace_id = ? and id = ?").get(wsId, t1) as { compaction: string },
      )
      expect(done.compaction).toBe("done")
    } finally {
      if (readerConn.open) readerConn.close()
      store.close()
    }
  })

  it("AC-36: a job leased before the gate is not reaped during it and resumes after", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-3-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c3" }
      const { job: otherJob } = await queue.enqueue(scope, { type: "ingest.preflight", idempotencyKey: "k-reap", payloadJson: "{}" })
      const claimed = await queue.claim("w1", ["ingest.preflight"], 30_000)
      expect(claimed?.id).toBe(otherJob.id)

      // Set maintenance flag active
      await store.writer.write((db) => {
        const exp = new Date(nowMs + 3_600_000).toISOString()
        db.prepare("insert into lease (name, owner_id, epoch, expires_at, heartbeat_at) values ('catalog-maintenance', 'compact:1', 1, ?, ?)").run(exp, clock.now().toISOString())
      })

      // Advance clock past otherJob's lease expiry while maintenance is active -> reaper must NOT reap it
      nowMs += 60_000
      const reapedDuring = await queue.reapExpired()
      expect(reapedDuring).toBe(0)
      const rowDuring = store.writer.readOnly((db) =>
        db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, otherJob.id) as { state: string },
      )
      expect(rowDuring.state).toBe("leased")

      // Release maintenance flag -> job can heartbeat/resume
      await store.writer.write((db) => {
        db.prepare("delete from lease where name = 'catalog-maintenance'").run()
      })
      const hb = await queue.heartbeat(otherJob.id, "w1", must(claimed).attempts)
      expect(hb).toBe("ok")
    } finally {
      store.close()
    }
  })

  it("AC-36: free space below 2 × a file's size defers as deferred:disk_full; VACUUM runs with SQLITE_TMPDIR under the data root", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })

      // Low free space -> deferred:disk_full
      const lowRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024) },
        ownerId: "compact:low", compactJobId: idGen.next("job"),
      })
      expect(lowRes.status).toBe("deferred:disk_full")

      // Adequate space -> succeeds and reports SQLITE_TMPDIR under dataRoot/tmp
      const okRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: "compact:ok", compactJobId: idGen.next("job"),
      })
      expect(okRes.status).toBe("done")
      expect(okRes.sqliteTmpDir).toBe(path.join(dir, "tmp"))
    } finally {
      store.close()
    }
  })

  it("AC-36: leased jobs not stopped within CS_PURGE_COMPACT_WAIT_S defer as deferred:leases_busy; the flag expires after CS_PURGE_COMPACT_MAX_S; a purge.compact queued longer than CS_PURGE_COMPACT_MAX_QUEUE_S is claimed while a purge is queued", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-5-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen, maxCompactQueueWaitS: 3_600 })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c5" }
      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })

      // 1. Leased job does not stop within CS_PURGE_COMPACT_WAIT_S -> deferred:leases_busy
      await queue.enqueue(scope, { type: "ingest.preflight", idempotencyKey: "busy-job", payloadJson: "{}" })
      const busyJob = await queue.claim("w1", ["ingest.preflight"], 600_000)
      expect(busyJob).not.toBeNull()

      const deferRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: "compact:busy", compactJobId: idGen.next("job"),
        waitSeconds: 300,
        sleep: (ms) => {
          nowMs += Math.max(ms, 150_000)
          return Promise.resolve()
        },
      })
      expect(deferRes.status).toBe("deferred:leases_busy")
      await queue.complete(must(busyJob).id, "w1", must(busyJob).attempts, { ok: true })

      // 2. purge.compact waits behind queued deletion.purge until CS_PURGE_COMPACT_MAX_QUEUE_S passes
      await queue.enqueue(scope, { type: "deletion.purge", idempotencyKey: "p-block", payloadJson: "{}" })
      const { job: cmpJob } = await queue.enqueuePurgeCompact(scope, "{}")
      expect(await queue.claim("w2", ["purge.compact"], 60_000)).toBeNull()

      // Advance past CS_PURGE_COMPACT_MAX_QUEUE_S (3600s) -> purge.compact is now claimed even while deletion.purge is queued
      nowMs += 3_601_000
      const claimedStarved = await queue.claim("w2", ["purge.compact"], 60_000)
      expect(claimedStarved?.id).toBe(cmpJob.id)
    } finally {
      store.close()
    }
  })

  it("AC-36: after the worker running purge.compact is killed with the flag held, claims and the reaper resume once CS_PURGE_COMPACT_MAX_S passes, and the maintenance-state projection shows the flag until then", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-6-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c6" }
      const expiresAt = new Date(nowMs + 3_600_000).toISOString()

      // Simulate crashed compaction worker leaving maintenance flag set
      await store.writer.write((db) => {
        db.prepare("insert into lease (name, owner_id, epoch, expires_at, heartbeat_at) values ('catalog-maintenance', 'dead-compact:1', 1, ?, ?)").run(expiresAt, clock.now().toISOString())
      })

      await queue.enqueue(scope, { type: "ingest.preflight", idempotencyKey: "j-wait", payloadJson: "{}" })

      // While flag is active: projection reports active and claims return null
      const projActive = store.writer.readOnly((db) => getMaintenanceState(db, clock.now().toISOString()))
      expect(projActive.active).toBe(true)
      expect(projActive.ownerId).toBe("dead-compact:1")
      expect(await queue.claim("w1", ["ingest.preflight"], 60_000)).toBeNull()

      // Advance past CS_PURGE_COMPACT_MAX_S (3600s) -> flag expired, projection inactive, claims resume
      nowMs += 3_601_000
      const projAfter = store.writer.readOnly((db) => getMaintenanceState(db, clock.now().toISOString()))
      expect(projAfter.active).toBe(false)
      expect(store.writer.readOnly((db) => isMaintenanceActiveInDb(db, clock.now().toISOString()))).toBe(false)
      const claimed = await queue.claim("w1", ["ingest.preflight"], 60_000)
      expect(claimed).not.toBeNull()
    } finally {
      store.close()
    }
  })

  it("AC-36: FTS5 and vector queries return the same hits before and after VACUUM", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-7-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const idx = createSqliteSearchIndex({
      dbPath: path.join(dir, "index", "index.db"),
      corpusId: prepared.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "m:4",
      role: "worker",
      useWorkerThread: false,
    })
    try {
      await idx.ensure()
      const wsId = prepared.defaultWorkspaceId
      const keptId = idGen.next("itv")
      const delId = idGen.next("itv")
      const vecKept = new Float32Array([1, 0, 0, 0])
      const vecDel = new Float32Array([0, 1, 0, 0])
      await idx.upsert([
        { docId: keptId, workspaceId: wsId, corpusId: prepared.corpus.corpusId, documentId: idGen.next("doc"), documentVersionId: idGen.next("dv"), itemId: idGen.next("itm"), kind: "chart", title: "Retained Inflation Chart", text: "Retained Inflation Chart", vector: vecKept },
        { docId: delId, workspaceId: wsId, corpusId: prepared.corpus.corpusId, documentId: idGen.next("doc"), documentVersionId: idGen.next("dv"), itemId: idGen.next("itm"), kind: "chart", title: "Deleted Outlier Chart", text: "Deleted Outlier Chart", vector: vecDel },
      ])
      await idx.deleteDocs([delId])

      const ftsBefore = await idx.queryText({ text: "Inflation", filter: { workspaceId: wsId }, limit: 10 })
      const vecBefore = await idx.queryVector({ vector: vecKept, arm: "vector", filter: { workspaceId: wsId }, limit: 10 })

      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })

      const res = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: "compact:fts", compactJobId: idGen.next("job"),
      })
      expect(res.status).toBe("done")

      const ftsAfter = await idx.queryText({ text: "Inflation", filter: { workspaceId: wsId }, limit: 10 })
      const vecAfter = await idx.queryVector({ vector: vecKept, arm: "vector", filter: { workspaceId: wsId }, limit: 10 })
      expect(ftsAfter.candidates.map((c) => c.docId)).toEqual(ftsBefore.candidates.map((c) => c.docId))
      expect(vecAfter.candidates.map((c) => c.docId)).toEqual(vecBefore.candidates.map((c) => c.docId))
    } finally {
      await idx.close()
      store.close()
    }
  })

  it("AC-36: while VACUUM holds the write lock, the event loop stays live, a busy heartbeat does not mark the compaction lease lost, and heartbeats resume after", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-8-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker", busyTimeoutMs: 50 })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "c8" }
      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })
      await queue.enqueuePurgeCompact(scope, "{}")
      const claimed = await queue.claim("w1", ["purge.compact"], 60_000)

      let timerTicks = 0
      const interval = setInterval(() => { timerTicks += 1 }, 20)
      let hbStatusDuringLock: "ok" | "lost" | null = null

      try {
        const res = await runPurgeCompact({
          dataRoot: dir, writer: store.writer, clock,
          disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
          ownerId: `${must(claimed).id}:1`, compactJobId: must(claimed).id,
          onDuringVacuumLockForTest: async () => {
            // Event loop must keep ticking while worker thread holds the write lock
            await new Promise((r) => setTimeout(r, 70))
            // Heartbeat hitting SQLITE_BUSY while maintenance is active returns "ok" (not "lost")
            hbStatusDuringLock = await queue.heartbeat(must(claimed).id, "w1", must(claimed).attempts)
          },
        })
        expect(res.status).toBe("done")
        expect(timerTicks).toBeGreaterThanOrEqual(2)
        expect(hbStatusDuringLock).toBe("ok")

        // Heartbeats commit normally after VACUUM finishes
        const afterHb = await queue.heartbeat(must(claimed).id, "w1", must(claimed).attempts)
        expect(afterHb).toBe("ok")
      } finally {
        clearInterval(interval)
      }
    } finally {
      store.close()
    }
  })

  it("AC-36: a purge.compact that ends dead is re-enqueued by the next retention.sweep and counted in compaction_deferrals", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cmp-9-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const t1 = idGen.next("tmb")
      const deadJobId = idGen.next("job")
      const now = clock.now().toISOString()
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, compaction_deferrals, deleted_at) values (?, ?, 'document', ?, 'pending', 0, ?)").run(wsId, t1, idGen.next("doc"), now)
        db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at, finished_at) values (?, ?, 'purge.compact', 'dead', ?, 'purge.compact:1', '{}', ?, ?, ?)").run(wsId, deadJobId, now, now, now, now)
      })

      const sweep = await runRetentionSweep({ catalog: store, clock })
      expect(sweep.deleted.compactionsReenqueued).toBe(1)

      const state = store.writer.readOnly((db) => ({
        deferrals: (db.prepare("select compaction_deferrals from tombstone where workspace_id = ? and id = ?").get(wsId, t1) as { compaction_deferrals: number }).compaction_deferrals,
        queuedCompact: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
      }))
      expect(state.deferrals).toBe(1)
      expect(state.queuedCompact).toBe(1)
    } finally {
      store.close()
    }
  })
})
