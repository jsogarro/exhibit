import { existsSync } from "node:fs"

import { expect } from "vitest"

import { BlobMissingError, blobObjectPath } from "../../../core/adapters/blob-fs"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import {
  type BlobFixture,
  createBlobFixture,
  MIME_BIN,
  MIME_PDF,
  MIME_TXT,
  mustAcquire,
} from "./blob-fixture"

function runGcForFixture(fx: BlobFixture, ownerId: string) {
  return runBlobsGc({
    blobs: fx.blobs,
    leases: fx.leases,
    clock: fx.clock,
    ownerId,
    leaseTtlMs: 60_000,
    maxWaitMs: 5_000,
    dataRoot: fx.tmp,
    isJobActive: (id) => fx.queue.isJobActive(id),
    listTombstoneHashes: () => fx.blobs.listTombstoneBlobHashes(),
  })
}

export async function caseReuseCommitRacingDelete(): Promise<void> {
  const fx = await createBlobFixture({ seed: 108 })
  try {
    const bytes = new TextEncoder().encode("reused-page-render")
    const l1 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_a:1" })
    const ref = await fx.blobs.put(fx.scope, l1, bytes, { mime: "image/png", maxBytes: 1024 })
    const src = await fx.store.unitOfWork(fx.scope, (tx) => tx.sources.create(fx.scope, { kind: "upload", name: "u", configJson: "{}" }))
    const doc1 = await fx.store.unitOfWork(fx.scope, (tx) => tx.documents.upsertByLocator(fx.scope, { sourceId: src.id, locator: "doc1.pdf" }))
    const dv1 = await fx.store.unitOfWork(fx.scope, (tx) =>
      tx.versions.create(fx.scope, { documentId: doc1.id, versionNo: 1, pdfSha256: ref.sha256, sizeBytes: ref.sizeBytes }),
    )
    await fx.leases.release("blobs", l1.ownerId, l1.epoch)

    await fx.store.writer.write((db) => {
      db.prepare("delete from document_version where workspace_id = ? and id = ?").run(fx.scope.workspaceId, dv1.id)
    })
    const lDel = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_del:1" })
    expect((await fx.blobs.deleteUnreferenced(lDel, [ref.sha256])).deleted).toBe(1)
    await fx.leases.release("blobs", lDel.ownerId, lDel.epoch)

    const doc2 = await fx.store.unitOfWork(fx.scope, (tx) => tx.documents.upsertByLocator(fx.scope, { sourceId: src.id, locator: "doc2.pdf" }))
    const lReuse = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_reuse:1" })
    await expect(fx.blobs.assertPresent(fx.scope, ref.sha256)).rejects.toThrow(BlobMissingError)

    await fx.blobs.put(fx.scope, lReuse, bytes, { mime: "image/png", maxBytes: 1024 })
    await fx.blobs.assertPresent(fx.scope, ref.sha256)
    await fx.store.unitOfWork(fx.scope, async (tx) => {
      await tx.lease.checkEpoch("blobs", lReuse.epoch)
      await tx.versions.create(fx.scope, { documentId: doc2.id, versionNo: 1, pdfSha256: ref.sha256, sizeBytes: ref.sizeBytes })
    })
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, ref.sha256))).toBe(true)
  } finally {
    fx.cleanup()
  }
}

export async function caseCommitFailureAfterUnlinkReputs(): Promise<void> {
  let failAfterUnlink = true
  const fx = await createBlobFixture({
    seed: 109,
    hooks: {
      afterUnlinkBeforeCommit: () => {
        if (failAfterUnlink) throw new Error("simulated-commit-failure-after-unlink")
      },
    },
  })
  try {
    const bytes = new TextEncoder().encode("unlink-then-rollback")
    const l1 = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_9:1" })
    const ref = await fx.blobs.put(fx.scope, l1, bytes, { mime: MIME_TXT, maxBytes: 1024 })

    await expect(fx.blobs.deleteUnreferenced(l1, [ref.sha256])).rejects.toThrow("simulated-commit-failure-after-unlink")
    const rowInDb = fx.store.writer.readOnly((db) =>
      db.prepare("select sha256 from blob where workspace_id = ? and sha256 = ?").get(fx.scope.workspaceId, ref.sha256),
    )
    expect(rowInDb).toBeDefined()
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, ref.sha256))).toBe(false)
    await expect(fx.blobs.assertPresent(fx.scope, ref.sha256)).rejects.toThrow(BlobMissingError)

    failAfterUnlink = false
    await fx.blobs.put(fx.scope, l1, bytes, { mime: MIME_TXT, maxBytes: 1024 })
    await expect(fx.blobs.assertPresent(fx.scope, ref.sha256)).resolves.toBeUndefined()
  } finally {
    fx.cleanup()
  }
}

export async function caseHundredHashBatchPartialDelete(): Promise<void> {
  const fx = await createBlobFixture({ seed: 110 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_10:1" })
    const hashes: string[] = []
    for (let i = 0; i < 100; i += 1) {
      const ref = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode(`batch-${String(i)}`), {
        mime: MIME_BIN,
        maxBytes: 1024,
      })
      hashes.push(ref.sha256)
    }

    const keptHash = hashes[42]
    const tmbId = fx.idGen.next("tmb")
    await fx.store.writer.write((db) => {
      const now = fx.clock.now().toISOString()
      db.prepare("insert into asset (workspace_id, id, kind, sha256, mime, created_at) values (?, ?, 'crop', ?, ?, ?)").run(
        fx.scope.workspaceId, fx.idGen.next("ast"), keptHash, MIME_BIN, now,
      )
      db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', 'doc_x', 'pending', ?)").run(
        fx.scope.workspaceId, tmbId, now,
      )
      const insTb = db.prepare("insert into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)")
      for (const h of hashes) insTb.run(fx.scope.workspaceId, tmbId, h)
    })

    expect(await fx.blobs.deleteUnreferenced(lease, hashes)).toEqual({ deleted: 99, kept: 1 })
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, keptHash))).toBe(true)
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, hashes[0]))).toBe(false)
    const remainingTb = fx.store.writer.readOnly((db) =>
      db.prepare("select count(*) as c from tombstone_blob where tombstone_id = ?").get(tmbId),
    ) as { readonly c: number }
    expect(remainingTb.c).toBe(0)
    expect(await fx.blobs.deleteUnreferenced(lease, hashes)).toEqual({ deleted: 0, kept: 1 })
  } finally {
    fx.cleanup()
  }
}

export async function caseTombstoneBlobDrainedVsLiveReferrer(): Promise<void> {
  const fx = await createBlobFixture({ seed: 111 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_11:1" })
    const refOnly = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("only-tombstone"), { mime: MIME_PDF, maxBytes: 1024 })
    const refLive = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("live-referrer"), { mime: MIME_PDF, maxBytes: 1024 })

    const tmbId = fx.idGen.next("tmb")
    await fx.store.writer.write((db) => {
      const now = fx.clock.now().toISOString()
      const srcId = fx.idGen.next("src")
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 's', '{}', ?)").run(fx.scope.workspaceId, srcId, now)
      db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, sha256, declared_sha256, state, created_at, updated_at) values (?, ?, ?, 'loc', 'f.pdf', ?, ?, 'rejected', ?, ?)").run(
        fx.scope.workspaceId, fx.idGen.next("up"), srcId, refOnly.sha256, refOnly.sha256, now, now,
      )
      db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, sha256, compaction, deleted_at) values (?, ?, 'document', 'doc_1', ?, 'pending', ?)").run(fx.scope.workspaceId, tmbId, refOnly.sha256, now)
      db.prepare("insert into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)").run(fx.scope.workspaceId, tmbId, refOnly.sha256)
      db.prepare("insert into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)").run(fx.scope.workspaceId, tmbId, refLive.sha256)
      db.prepare("insert into asset (workspace_id, id, kind, sha256, mime, created_at) values (?, ?, 'pdf', ?, ?, ?)").run(fx.scope.workspaceId, fx.idGen.next("ast"), refLive.sha256, MIME_PDF, now)
    })
    await fx.leases.release("blobs", lease.ownerId, lease.epoch)

    expect((await runGcForFixture(fx, "job_gc_11:1")).deleted).toBe(1)
    expect(await fx.blobs.exists(fx.scope, refOnly.sha256)).toBe(false)
    expect(await fx.blobs.exists(fx.scope, refLive.sha256)).toBe(true)
  } finally {
    fx.cleanup()
  }
}

export async function caseBlobsGcTakesBlobsNeverMaintenance(): Promise<void> {
  const acquired: string[] = []
  const fx = await createBlobFixture({
    seed: 112,
    onLeaseEvent: (e) => { if (e.action === "acquire") acquired.push(e.name) },
  })
  try {
    await runGcForFixture(fx, "job_gc_12:1")
    expect(acquired).toContain("blobs")
    expect(acquired).not.toContain("catalog-maintenance")
  } finally {
    fx.cleanup()
  }
}

export async function caseBlobsGcKeepsReportAndExport(): Promise<void> {
  const fx = await createBlobFixture({ seed: 113 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_13:1" })
    const rptRef = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("report-pdf"), { mime: MIME_PDF, maxBytes: 1024 })
    const expRef = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("export-csv"), { mime: "text/csv", maxBytes: 1024 })
    const orphan = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("orphan"), { mime: MIME_BIN, maxBytes: 1024 })

    await fx.store.writer.write((db) => {
      const now = fx.clock.now().toISOString()
      const rptId = fx.idGen.next("rpt")
      db.prepare("insert into report (workspace_id, id, title, owner_id, created_at) values (?, ?, 'R', ?, ?)").run(fx.scope.workspaceId, rptId, fx.prep.localUserId, now)
      db.prepare("insert into report_version (workspace_id, id, report_id, version_no, spec_json, pdf_sha256, state, created_at) values (?, ?, ?, 1, '{}', ?, 'ready', ?)").run(fx.scope.workspaceId, fx.idGen.next("rpv"), rptId, rptRef.sha256, now)
      const astId = fx.idGen.next("ast")
      db.prepare("insert into asset (workspace_id, id, kind, sha256, mime, created_at) values (?, ?, 'export', ?, 'text/csv', ?)").run(fx.scope.workspaceId, astId, expRef.sha256, now)
      db.prepare("insert into export (workspace_id, id, subject_type, subject_id, format, state, asset_id, created_by, created_at) values (?, ?, 'item', 'itm_1', 'csv', 'ready', ?, ?, ?)").run(fx.scope.workspaceId, fx.idGen.next("exp"), astId, fx.prep.localUserId, now)
    })
    await fx.leases.release("blobs", lease.ownerId, lease.epoch)

    expect((await runGcForFixture(fx, "job_gc_13:1")).deleted).toBe(1)
    expect(await fx.blobs.exists(fx.scope, rptRef.sha256)).toBe(true)
    expect(await fx.blobs.exists(fx.scope, expRef.sha256)).toBe(true)
    expect(await fx.blobs.exists(fx.scope, orphan.sha256)).toBe(false)
  } finally {
    fx.cleanup()
  }
}

export async function caseBlobsGcDeletes2500In25Txns(): Promise<void> {
  let txCount = 0
  const fx = await createBlobFixture({ seed: 114, hooks: { onDeleteBatchTx: () => { txCount += 1 } } })
  try {
    const now = fx.clock.now().toISOString()
    await fx.store.writer.write((db) => {
      const ins = db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 4, ?, ?, ?)")
      for (let i = 0; i < 2500; i += 1) {
        const sha = i.toString(16).padStart(64, "0")
        ins.run(fx.scope.workspaceId, sha, MIME_BIN, `blobs/w/${fx.scope.workspaceId}/${sha.slice(0, 2)}/${sha}`, now)
      }
    })
    const res = await runGcForFixture(fx, "job_gc_14:1")
    expect(res.deleted).toBe(2500)
    expect(txCount).toBe(25)
  } finally {
    fx.cleanup()
  }
}
