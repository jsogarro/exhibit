import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runPurgeCompact } from "../../../core/application/deletion/compact"
import { createCheckpointTracker } from "../../../worker/checkpoints"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("compact/gate", () => {
  it("AC-36: [r7#4] an ingest job waiting for blobs when compaction starts counts as stopped, so no deferred:leases_busy, and purge.compact never acquires blobs", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-compact-gate-"))
    dirs.push(dir)
    const nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({
      dbPath: path.join(dir, "catalog.db"),
      clock,
      idGen,
      role: "worker",
    })

    const leaseActions: { action: string; name: string; ownerId: string }[] = []
    const leases = createSqliteLeaseStore({
      writer: store.writer,
      clock,
      onLeaseEvent: (ev) => {
        leaseActions.push({ action: ev.action, name: ev.name, ownerId: ev.ownerId })
      },
    })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    const checkpoints = createCheckpointTracker()

    try {
      // Hold blobs lease as backup, and lease an ingest job that is waiting for blobs
      const backupLease = await leases.acquire("blobs", "backup-job:1", 60_000)
      expect(backupLease).not.toBeNull()

      const scope = {
        workspaceId: prepared.defaultWorkspaceId,
        actor: { kind: "system" as const, component: "test" },
        requestId: "r7-4",
      }
      const { job: ingestJob } = await queue.enqueue(scope, {
        type: "ingest.extract_version",
        idempotencyKey: "ingest-waiting-blobs",
        payloadJson: "{}",
      })
      const claimedIngest = await queue.claim("w1", ["ingest.extract_version"], 60_000)
      expect(claimedIngest?.id).toBe(ingestJob.id)

      // Mark the ingest job as parked at a checkpoint waiting on blobs
      checkpoints.markWaitingForBlobs(ingestJob.id)

      // Seed a pending tombstone with no tombstone_blob rows
      const tmbId = idGen.next("tmb")
      await store.writer.write((db) => {
        db.prepare(
          `insert into tombstone (workspace_id, id, entity_type, entity_id, locator, sha256, compaction, deleted_at)
           values (?, ?, 'document', ?, 'doc.pdf', ?, 'pending', ?)`,
        ).run(prepared.defaultWorkspaceId, tmbId, idGen.next("doc"), "a".repeat(64), clock.now().toISOString())
      })

      const { job: compactJob } = await queue.enqueuePurgeCompact(scope, JSON.stringify({ trigger: "test" }))
      const claimedCompact = await queue.claim("w2", ["purge.compact"], 60_000)
      expect(claimedCompact?.id).toBe(compactJob.id)

      const res = await runPurgeCompact({
        dataRoot: dir,
        writer: store.writer,
        clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        checkpoints,
        ownerId: `${compactJob.id}:1`,
        compactJobId: compactJob.id,
        waitSeconds: 1,
        maxSeconds: 3600,
      })

      expect(res.status).toBe("done")
      expect(res.coveredTombstoneIds).toContain(tmbId)
      expect(leaseActions.filter((a) => a.ownerId === `${compactJob.id}:1` && a.name === "blobs")).toEqual([])
      const blobsLeaseRow = store.writer.readOnly(
        (db) => db.prepare("select owner_id from lease where name = 'blobs'").get() as { readonly owner_id: string } | undefined,
      )
      expect(blobsLeaseRow?.owner_id).toBe("backup-job:1")

      if (backupLease) {
        await leases.release(backupLease.name, backupLease.ownerId, backupLease.epoch)
      }
    } finally {
      store.close()
    }
  })
})
