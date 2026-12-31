import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createLeaseCoordinator, createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import { runPurgeCompact } from "../../../core/application/deletion/compact"
import { runDocumentPurge } from "../../../core/application/deletion/purge"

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

describe("purge/terminal-drain", () => {
  it("AC-36: [r7#13] a purge forced failed has its tombstone_blob rows drained by the next blobs.gc and its tombstone reaches done", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-terminal-drain-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    const coord = createLeaseCoordinator({ leases, clock, ttlMs: 60_000, maxWaitMs: 5_000 })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "r7-13" }
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 failed-purge-drain")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

      await coord.withLease({ name: "blobs", ownerId: "seed:1" }, async (lease) => {
        await blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
        await store.writer.write((db) => {
          const now = clock.now().toISOString()
          db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'f.pdf', 'F', ?)").run(wsId, docId, srcId, now)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
          db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        })
      })

      // Purge commits catalog transaction, then fails before blob step
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir,
            writer: store.writer,
            blobs,
            leases,
            clock,
            idGen,
            leaseTtlMs: 60_000,
            blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => {
              queue.enqueuePurgeCompactInTx(
                db as Parameters<typeof queue.enqueuePurgeCompactInTx>[0],
                sc,
                '{"trigger":"purge"}',
              )
            },
            onAfterPurgeTxBeforeBlobStep: () => {
              throw Object.assign(new Error("forced purge failure"), { code: "forced_fail", retryable: false })
            },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:1", deletedBy: prepared.localUserId },
        ),
      ).rejects.toThrow("forced purge failure")

      // Tombstone exists with pending tombstone_blob row and no purge.compact queued yet
      const pendingBefore = store.writer.readOnly((db) => ({
        tbCount: (db.prepare("select count(*) as c from tombstone_blob").get() as { c: number }).c,
        compactCount: (db.prepare("select count(*) as c from job where type = 'purge.compact' and state = 'queued'").get() as { c: number }).c,
      }))
      expect(pendingBefore.tbCount).toBeGreaterThan(0)
      expect(pendingBefore.compactCount).toBe(0)

      // Next blobs.gc drains tombstone_blob rows and enqueues purge.compact
      await runBlobsGc({
        blobs,
        leases,
        clock,
        ownerId: "gc:1",
        leaseTtlMs: 60_000,
        maxWaitMs: 5_000,
        dataRoot: dir,
        isJobActive: () => false,
        listTombstoneHashes: () => blobs.listTombstoneBlobHashes(),
        onTombstonesClearedInBatch: (db, clearedIds) => {
          if (clearedIds.length > 0) {
            queue.enqueuePurgeCompactInTx(
              db as Parameters<typeof queue.enqueuePurgeCompactInTx>[0],
              scope,
              JSON.stringify({ trigger: "blobs.gc" }),
            )
          }
        },
      })

      const afterGc = store.writer.readOnly((db) => ({
        tbCount: (db.prepare("select count(*) as c from tombstone_blob").get() as { c: number }).c,
        compactCount: (db.prepare("select count(*) as c from job where type = 'purge.compact' and state = 'queued'").get() as { c: number }).c,
      }))
      expect(afterGc.tbCount).toBe(0)
      expect(afterGc.compactCount).toBe(1)

      const compactJob = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(compactJob).not.toBeNull()
      const compactRes = await runPurgeCompact({
        dataRoot: dir,
        writer: store.writer,
        clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(compactJob).id}:1`,
        compactJobId: must(compactJob).id,
      })
      expect(compactRes.status).toBe("done")

      const tmb = store.writer.readOnly((db) =>
        db.prepare("select compaction from tombstone where workspace_id = ?").get(wsId) as { compaction: string },
      )
      expect(tmb.compaction).toBe("done")
    } finally {
      store.close()
    }
  })
})
