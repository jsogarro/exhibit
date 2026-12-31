import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue } from "../../../core/adapters/queue-sqlite"
import { runPurgeCompact } from "../../../core/application/deletion/compact"
import { getMaintenanceState } from "../../../core/application/deletion/maintenance"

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

describe("compact/second-purge", () => {
  it("AC-36: a purge after a finished compaction gets a new purge.compact", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-compact-2nd-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "p1" }
      const t1 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
      })

      const first = await queue.enqueuePurgeCompact(scope, "{}")
      expect(first.created).toBe(true)
      expect(first.job.idempotencyKey).toBe("purge.compact:1")
      const claimed1 = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(claimed1?.id).toBe(first.job.id)
      const res1 = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed1).id}:1`, compactJobId: must(claimed1).id,
      })
      expect(res1.status).toBe("done")
      await queue.complete(must(claimed1).id, "w1", must(claimed1).attempts, res1)

      // Second purge after finished compaction gets a new purge.compact with key purge.compact:2
      const t2 = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t2, idGen.next("doc"), clock.now().toISOString())
      })
      const second = await queue.enqueuePurgeCompact(scope, "{}")
      expect(second.created).toBe(true)
      expect(second.job.id).not.toBe(first.job.id)
      expect(second.job.idempotencyKey).toBe("purge.compact:2")
    } finally {
      store.close()
    }
  })

  it("AC-36: a purge that commits during a running compaction is covered by that VACUUM or causes one more run, and two purges during one leased compaction end with both tombstones done", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-compact-overlap-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "ov" }
      const t1 = idGen.next("tmb")
      const t2 = idGen.next("tmb")
      const t3 = idGen.next("tmb")
      const tPendingBlob = idGen.next("tmb")

      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t1, idGen.next("doc"), clock.now().toISOString())
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, tPendingBlob, idGen.next("doc"), clock.now().toISOString())
        db.prepare("insert into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)").run(wsId, tPendingBlob, "b".repeat(64))
      })

      const j1 = await queue.enqueuePurgeCompact(scope, "{}")
      const claimed1 = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(claimed1?.id).toBe(j1.job.id)

      // While compaction 1 is running its FTS/vacuum phase (after reading covered set), two new purges commit and enqueue purge.compact
      const res1 = await runPurgeCompact({
        dataRoot: dir,
        writer: store.writer,
        clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed1).id}:1`,
        compactJobId: must(claimed1).id,
        onAfterCoveredSetRead: async () => {
          // Covered set MUST be read only AFTER the catalog-maintenance flag is held (V5A-16)
          expect(store.writer.readOnly((db) => getMaintenanceState(db, clock.now().toISOString())).active).toBe(true)
          await store.writer.write((db) => {
            db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t2, idGen.next("doc"), clock.now().toISOString())
            queue.enqueuePurgeCompactInTx(db, scope, "{}")
          })
          await store.writer.write((db) => {
            db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', ?, 'pending', ?)").run(wsId, t3, idGen.next("doc"), clock.now().toISOString())
            queue.enqueuePurgeCompactInTx(db, scope, "{}")
          })
        },
      })
      expect(res1.status).toBe("done")
      expect(res1.coveredTombstoneIds).toEqual([t1])
      expect(res1.coveredTombstoneIds).not.toContain(tPendingBlob)
      await queue.complete(must(claimed1).id, "w1", must(claimed1).attempts, res1)

      // Clear tPendingBlob's tombstone_blob so final check covers it or assert it stayed pending
      const pendingBlobState = store.writer.readOnly((db) =>
        (db.prepare("select compaction from tombstone where workspace_id = ? and id = ?").get(wsId, tPendingBlob) as { compaction: string }).compaction,
      )
      expect(pendingBlobState).toBe("pending")
      await store.writer.write((db) => {
        db.prepare("delete from tombstone_blob where workspace_id = ? and tombstone_id = ?").run(wsId, tPendingBlob)
      })

      // Exactly ONE queued purge.compact exists for both t2 and t3, and t2/t3 were NOT falsely marked done by run 1
      const mid = store.writer.readOnly((db) => ({
        queued: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
        t2State: (db.prepare("select compaction from tombstone where workspace_id = ? and id = ?").get(wsId, t2) as { compaction: string }).compaction,
        t3State: (db.prepare("select compaction from tombstone where workspace_id = ? and id = ?").get(wsId, t3) as { compaction: string }).compaction,
      }))
      expect(mid.queued).toBe(1)
      expect(mid.t2State).toBe("pending")
      expect(mid.t3State).toBe("pending")

      // Run 2 finishes both t2 and t3
      const claimed2 = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(claimed2).not.toBeNull()
      const res2 = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(claimed2).id}:1`, compactJobId: must(claimed2).id,
      })
      expect(res2.status).toBe("done")
      expect(res2.coveredTombstoneIds).toContain(t2)
      expect(res2.coveredTombstoneIds).toContain(t3)

      const finalStates = store.writer.readOnly((db) =>
        db.prepare("select id, compaction from tombstone where workspace_id = ? order by id").all(wsId) as { id: string; compaction: string }[],
      )
      expect(finalStates.every((r) => r.compaction === "done")).toBe(true)
    } finally {
      store.close()
    }
  })
})
