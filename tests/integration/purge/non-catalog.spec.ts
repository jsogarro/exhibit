import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import { txnGuard } from "../../../core/adapters/txn-guard"
import { scanCanaryResidue } from "../../../core/application/deletion/canary-scan"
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

describe("purge/non-catalog", () => {
  it("AC-36: index.db docs and embeddings.db entries are removed before the purge transaction, idempotently, and a kill before or after the transaction converges", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-noncat-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    const embedCache = createSqliteEmbedCache({ dbPath: path.join(dir, "cache", "embeddings.db"), role: "worker" })
    const rawSearchIndex = createSqliteSearchIndex({
      dbPath: path.join(dir, "index", "index.db"),
      corpusId: prepared.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "test-model:4",
      role: "worker",
      useWorkerThread: false,
    })
    const searchIndex = txnGuard(rawSearchIndex, { name: "SearchIndex" })

    try {
      await searchIndex.ensure()
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "noncat" }
      const now = clock.now().toISOString()

      const CANARY = "ZEBRA_NONCAT_CANARY_98213"
      const pdfBytes = new TextEncoder().encode(`%PDF-1.4 ${CANARY}`)
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const inputSha = createHash("sha256").update(CANARY).digest("hex")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itmId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const artId = idGen.next("art")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'nc.pdf', ?, ?)").run(wsId, docId, srcId, CANARY, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, render_sha256, extractor_fingerprint, schema_version, blob_sha256, status, created_at) values (?, ?, ?, 'fp1', 1, ?, 'ok', ?)").run(wsId, artId, pdfSha, pdfSha, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, artifact_id, status) values (?, ?, 1, ?, 'ok')").run(wsId, dvId, artId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
           values (?, ?, ?, ?, 1, 1, 'chart', ?, 1, ?, ?, 'stage1', 'live', ?)`,
        ).run(wsId, itvId, itmId, dvId, CANARY, CANARY, CANARY, now)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      await searchIndex.upsert([{
        docId: itvId, workspaceId: wsId, corpusId: prepared.corpus.corpusId, documentId: docId,
        documentVersionId: dvId, itemId: itmId, kind: "chart", title: CANARY, text: CANARY,
        vector: new Float32Array([0.11, 0.22, 0.33, 0.44]),
      }])
      await embedCache.putWithOwner({
        workspaceId: wsId, documentVersionId: dvId, model: "test-model", dims: 4,
        inputSha256: inputSha, vector: new Float32Array([0.11, 0.22, 0.33, 0.44]),
      })

      // Kill right before the purge transaction (after non-catalog removals)
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, searchIndex, embedCache,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
            onBeforePurgeTx: () => { throw new Error("kill_before_tx") },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:kill1", deletedBy: usrId },
        ),
      ).rejects.toThrow("kill_before_tx")

      // Index doc and embeddings owner/cache entries are already gone; extraction_artifact stays until the purge tx
      expect((await searchIndex.listDocIds()).ids).toEqual([])
      expect(await embedCache.listOwners(wsId, dvId)).toEqual([])
      expect(await embedCache.get({ workspaceId: wsId, model: "test-model", dims: 4, inputSha256: inputSha })).toBeNull()
      const artBeforeTx = store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from extraction_artifact where workspace_id = ? and id = ?").get(wsId, artId) as { c: number }).c,
      )
      expect(artBeforeTx).toBe(1)

      // Retry converges cleanly
      await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, searchIndex, embedCache,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:retry", deletedBy: usrId },
      )

      const compactJob = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(compactJob).not.toBeNull()
      await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(compactJob).id}:1`, compactJobId: must(compactJob).id,
      })

      const residue = scanCanaryResidue({
        dataRoot: dir,
        needles: [CANARY, inputSha],
        filesOnly: [path.join(dir, "index", "index.db"), path.join(dir, "cache", "embeddings.db")],
      })
      expect(residue.hits).toEqual([])
    } finally {
      await searchIndex.close()
      embedCache.close()
      store.close()
    }
  })

  it("AC-36: ?purge=true first marks the document trashed in its own transaction, so a failed purge leaves it in the trash, never live and unsearchable", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-noncat-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'live.pdf', 'Live', ?, null)").run(wsId, docId, srcId, now)
      })

      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            onBeforePurgeTx: () => { throw new Error("crash_after_noncat") },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:fail", deletedBy: prepared.localUserId },
        ),
      ).rejects.toThrow("crash_after_noncat")

      const docRow = store.writer.readOnly((db) =>
        db.prepare("select deleted_at from document where workspace_id = ? and id = ?").get(wsId, docId) as { deleted_at: string | null },
      )
      expect(docRow.deleted_at).not.toBeNull()

      // Retry completes
      const res = await runDocumentPurge(
        { dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000 },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:retry2", deletedBy: prepared.localUserId },
      )
      expect(res.tombstoneId).toMatch(/^tmb_/)
    } finally {
      store.close()
    }
  })

  it("AC-36: a purge that inserts no tombstone_blob row enqueues purge.compact in its own transaction, and one that rolls back leaves none", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-noncat-3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'zero.pdf', 'ZeroHash', ?, ?)").run(wsId, docId, srcId, now, now)
      })

      // Rollback before commit leaves zero purge.compact jobs
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
            onInsidePurgeTxBeforeCommit: () => { throw new Error("abort_purge_tx") },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:rb", deletedBy: prepared.localUserId },
        ),
      ).rejects.toThrow("abort_purge_tx")

      const afterRb = store.writer.readOnly((db) =>
        (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact'").get(wsId) as { c: number }).c,
      )
      expect(afterRb).toBe(0)

      // Commit enqueues purge.compact inside the purge transaction
      await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:ok", deletedBy: prepared.localUserId },
      )

      const afterCommit = store.writer.readOnly((db) =>
        (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
      )
      expect(afterCommit).toBe(1)
    } finally {
      store.close()
    }
  })

  it("AC-36: the transaction that deletes a tombstone's last tombstone_blob row enqueues purge.compact, after the first batch none is queued, and a rolled-back last batch enqueues none", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-noncat-4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })

    const wsId = prepared.defaultWorkspaceId
    const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "batch3" }
    let batchCount = 0
    let failOnBatch3 = true
    const queuedAfterEachBatch: number[] = []

    const blobs = createFsBlobStore({
      dataRoot: dir,
      writer: store.writer,
      clock,
      role: "worker",
      hooks: {
        onDeleteBatchTx: () => { batchCount += 1 },
        afterUnlinkBeforeCommit: () => {
          if (failOnBatch3 && batchCount === 3) {
            throw new Error("rollback_last_batch")
          }
        },
      },
    })

    try {
      // Create 205 blobs (3 batches: 100, 100, 5) linked to one document
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const hashes: string[] = []
      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      for (let i = 0; i < 205; i += 1) {
        const bytes = new TextEncoder().encode(`blob-batch-payload-${String(i)}`)
        const ref = await blobs.put(scope, must(lease), bytes, { mime: "image/jpeg", maxBytes: 1024 })
        hashes.push(ref.sha256)
      }
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'b.pdf', 'B', ?, ?)").run(wsId, docId, srcId, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, 10, 'published', ?)").run(wsId, dvId, docId, hashes[0], now)
        for (let i = 1; i < hashes.length; i += 1) {
          db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, ?, ?, 'ok')").run(wsId, dvId, i, hashes[i])
        }
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      // First run: fails on batch 3 commit
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
            onAfterDeleteBatch: () => {
              const q = store.writer.readOnly((db) =>
                (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
              )
              queuedAfterEachBatch.push(q)
            },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:b1", deletedBy: prepared.localUserId },
        ),
      ).rejects.toThrow("rollback_last_batch")

      // After batch 1 and 2, zero purge.compact queued; rolled-back batch 3 also left zero
      const afterFail = store.writer.readOnly((db) => ({
        compactQueued: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
        remainingTb: (db.prepare("select count(*) as c from tombstone_blob where workspace_id = ?").get(wsId) as { c: number }).c,
      }))
      expect(afterFail.compactQueued).toBe(0)
      expect(afterFail.remainingTb).toBe(5)

      // Retry without rollback: clears final 5 rows and enqueues exactly one purge.compact
      failOnBatch3 = false
      await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:b2", deletedBy: prepared.localUserId },
      )

      const afterRetry = store.writer.readOnly((db) => ({
        compactQueued: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'purge.compact' and state = 'queued'").get(wsId) as { c: number }).c,
        remainingTb: (db.prepare("select count(*) as c from tombstone_blob where workspace_id = ?").get(wsId) as { c: number }).c,
      }))
      expect(afterRetry.remainingTb).toBe(0)
      expect(afterRetry.compactQueued).toBe(1)
      expect(queuedAfterEachBatch.every((c) => c === 0)).toBe(true)
    } finally {
      store.close()
    }
  })
})
