import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createLeaseCoordinator, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runBackupLeaseCore } from "../../../core/application/backup/run"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import { runDocumentPurge } from "../../../core/application/deletion/purge"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("purge/backup-lease", () => {
  it("AC-93: [r7#5b] a purge enqueued during the backup snapshot does not fail the backup; blobs.gc, deletion.purge and a blob write each wait while backup holds the lease and progress after its release", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-backup-lease-"))
    const backupDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-backup-out-"))
    dirs.push(dir, backupDir)

    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leaseLog: { readonly action: string; readonly name: string; readonly ownerId: string }[] = []
    const leases = createSqliteLeaseStore({
      writer: store.writer,
      clock,
      onLeaseEvent: (ev) => { leaseLog.push({ action: ev.action, name: ev.name, ownerId: ev.ownerId }) },
    })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const catalogFiles = createSqliteCatalogFiles()
    const coord = createLeaseCoordinator({ leases, clock, ttlMs: 60_000, maxWaitMs: 10_000, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))) })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 backup-lease-canary")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

      // Seed one document with one PDF blob
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      await coord.withLease({ name: "blobs", ownerId: "seed:1" }, async (lease) => {
        await blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
        await store.writer.write((db) => {
          const now = clock.now().toISOString()
          db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'a.pdf', 'A', ?)").run(wsId, docId, srcId, now)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
          db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        })
      })

      let releaseSnapshotGate!: () => void
      const snapshotGate = new Promise<void>((r) => { releaseSnapshotGate = r })
      let snapshotEntered!: () => void
      const onSnapshotEntered = new Promise<void>((r) => { snapshotEntered = r })

      const backupPromise = runBackupLeaseCore(
        { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 10_000 },
        {
          targetDir: backupDir,
          ownerId: "backup:1",
          onAfterSnapshotBeforeBlobCopy: async () => {
            snapshotEntered()
            await snapshotGate
          },
        },
      )

      await onSnapshotEntered

      // Start all three waiters while backup holds 'blobs'
      const purgePromise = runDocumentPurge({
        dataRoot: dir,
        writer: store.writer,
        blobs,
        leases,
        clock,
        idGen,
        leaseTtlMs: 60_000,
        blobsLeaseWaitMs: 10_000,
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))),
      }, { workspaceId: wsId, documentId: docId, ownerId: "purge:1", deletedBy: prepared.localUserId })

      const gcPromise = runBlobsGc({
        blobs,
        leases,
        clock,
        ownerId: "gc:1",
        leaseTtlMs: 60_000,
        maxWaitMs: 10_000,
        dataRoot: dir,
        isJobActive: () => false,
        listTombstoneHashes: () => blobs.listTombstoneBlobHashes(),
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))),
      })

      const extraBytes = new TextEncoder().encode("post-backup-blob")
      const blobWritePromise = coord.withLease({ name: "blobs", ownerId: "writer:1" }, async (lease) =>
        blobs.put(scope, lease, extraBytes, { mime: "text/plain", maxBytes: 1024 }),
      )

      // Give waiters a tick to confirm none acquired 'blobs' yet
      await new Promise((r) => setTimeout(r, 40))
      const afterBackupAcquire = leaseLog.slice(leaseLog.findIndex((e) => e.ownerId === "backup:1" && e.action === "acquire") + 1)
      expect(afterBackupAcquire.filter((e) => e.name === "blobs" && e.action === "acquire")).toEqual([])

      releaseSnapshotGate()

      const [backupRes, purgeRes, gcRes, writeRes] = await Promise.all([backupPromise, purgePromise, gcPromise, blobWritePromise])
      expect(backupRes.complete).toBe(true)
      expect(backupRes.copiedBlobs).toBeGreaterThanOrEqual(1)
      expect(purgeRes.tombstoneId).toMatch(/^tmb_/)
      expect(gcRes.deleted).toBeGreaterThanOrEqual(0)
      expect(writeRes.sha256).toBe(createHash("sha256").update(extraBytes).digest("hex"))

      const releaseIdx = leaseLog.findIndex((e) => e.ownerId === "backup:1" && e.action === "release")
      expect(releaseIdx).toBeGreaterThanOrEqual(0)
      for (const owner of ["purge:1", "gc:1", "writer:1"]) {
        const acqIdx = leaseLog.findIndex((e) => e.ownerId === owner && e.name === "blobs" && e.action === "acquire")
        expect(acqIdx).toBeGreaterThan(releaseIdx)
      }
    } finally {
      store.close()
    }
  })
})
