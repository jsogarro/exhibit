import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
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

async function seedMultiBatchDoc(dir: string, count: number) {
  const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
  const idGen = createNodeIdGen(clock)
  const prepared = await prepareDataRoot(dir, { clock })
  const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
  const leases = createSqliteLeaseStore({ writer: store.writer, clock })
  const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
  const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

  const wsId = prepared.defaultWorkspaceId
  const usrId = prepared.localUserId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "seed" }
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const hashes: string[] = []
  const lease = await leases.acquire("blobs", "seed:1", 60_000)
  for (let i = 0; i < count; i += 1) {
    const ref = await blobs.put(scope, must(lease), new TextEncoder().encode(`crash-batch-${String(i)}`), { mime: "image/jpeg", maxBytes: 1024 })
    hashes.push(ref.sha256)
  }
  await store.writer.write((db) => {
    const now = clock.now().toISOString()
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'crash.pdf', 'Crash', ?, ?)").run(wsId, docId, srcId, now, now)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, 10, 'published', ?)").run(wsId, dvId, docId, hashes[0], now)
    for (let i = 1; i < hashes.length; i += 1) {
      db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, ?, ?, 'ok')").run(wsId, dvId, i, hashes[i])
    }
  })
  await leases.release("blobs", "seed:1", must(lease).epoch)
  return { clock, idGen, store, leases, blobs, queue, wsId, usrId, scope, docId }
}

describe("purge/crash", () => {
  it("AC-36: a worker killed after the purge transaction and after the first delete batch resumes only the blob step, and its last transaction enqueues purge.compact", async () => {
    // Run 1: crash after first delete batch, retry resumes only blob step
    const dir1 = mkdtempSync(path.join(os.tmpdir(), "exhibit-crash-1-"))
    dirs.push(dir1)
    const s1 = await seedMultiBatchDoc(dir1, 130)
    try {
      let batches = 0
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir1, writer: s1.store.writer, blobs: s1.blobs, leases: s1.leases, clock: s1.clock, idGen: s1.idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => { s1.queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
            onAfterDeleteBatch: () => {
              batches += 1
              if (batches === 1) throw new Error("kill_after_batch_1")
            },
          },
          { workspaceId: s1.wsId, documentId: s1.docId, ownerId: "purge:c1", deletedBy: s1.usrId },
        ),
      ).rejects.toThrow("kill_after_batch_1")

      const mid = s1.store.writer.readOnly((db) => ({
        tb: (db.prepare("select count(*) as c from tombstone_blob where workspace_id = ?").get(s1.wsId) as { c: number }).c,
        compact: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(s1.wsId) as { c: number }).c,
      }))
      expect(mid.tb).toBe(30)
      expect(mid.compact).toBe(0)

      // Retry resumes ONLY the blob step (resumedBlobStepOnly: true)
      const retryRes = await runDocumentPurge(
        {
          dataRoot: dir1, writer: s1.store.writer, blobs: s1.blobs, leases: s1.leases, clock: s1.clock, idGen: s1.idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { s1.queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: s1.wsId, documentId: s1.docId, ownerId: "purge:c2", deletedBy: s1.usrId },
      )
      expect(retryRes.resumedBlobStepOnly).toBe(true)

      const afterRetry = s1.store.writer.readOnly((db) => ({
        tb: (db.prepare("select count(*) as c from tombstone_blob where workspace_id = ?").get(s1.wsId) as { c: number }).c,
        compact: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(s1.wsId) as { c: number }).c,
      }))
      expect(afterRetry.tb).toBe(0)
      expect(afterRetry.compact).toBe(1)

      const cJob = await s1.queue.claim("w1", ["purge.compact"], 60_000)
      const cRes = await runPurgeCompact({
        dataRoot: dir1, writer: s1.store.writer, clock: s1.clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(cJob).id}:1`, compactJobId: must(cJob).id,
      })
      expect(cRes.status).toBe("done")
    } finally {
      s1.store.close()
    }

    // Run 2 & 3: purge forced dead and forced failed -> blobs.gc drains tombstone_blob rows -> tombstone reaches done
    for (const forcedState of ["dead", "failed"] as const) {
      const dirN = mkdtempSync(path.join(os.tmpdir(), `exhibit-crash-${forcedState}-`))
      dirs.push(dirN)
      const sn = await seedMultiBatchDoc(dirN, 12)
      try {
        await expect(
          runDocumentPurge(
            {
              dataRoot: dirN, writer: sn.store.writer, blobs: sn.blobs, leases: sn.leases, clock: sn.clock, idGen: sn.idGen,
              leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
              onAfterPurgeTxBeforeBlobStep: () => { throw new Error(`forced_${forcedState}`) },
            },
            { workspaceId: sn.wsId, documentId: sn.docId, ownerId: `purge:${forcedState}`, deletedBy: sn.usrId },
          ),
        ).rejects.toThrow(`forced_${forcedState}`)

        await runBlobsGc({
          blobs: sn.blobs, leases: sn.leases, clock: sn.clock, ownerId: `gc:${forcedState}`,
          leaseTtlMs: 60_000, maxWaitMs: 5_000, dataRoot: dirN, isJobActive: () => false,
          listTombstoneHashes: () => sn.blobs.listTombstoneBlobHashes(),
          onTombstonesClearedInBatch: (db, cleared) => {
            if (cleared.length > 0) sn.queue.enqueuePurgeCompactInTx(db as never, sn.scope, "{}")
          },
        })

        const cJob = await sn.queue.claim("w1", ["purge.compact"], 60_000)
        expect(cJob).not.toBeNull()
        const cRes = await runPurgeCompact({
          dataRoot: dirN, writer: sn.store.writer, clock: sn.clock,
          disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
          ownerId: `${must(cJob).id}:1`, compactJobId: must(cJob).id,
        })
        expect(cRes.status).toBe("done")
      } finally {
        sn.store.close()
      }
    }
  })
})
