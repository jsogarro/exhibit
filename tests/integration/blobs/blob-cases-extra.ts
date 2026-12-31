import { existsSync } from "node:fs"

import { expect } from "vitest"

import { blobObjectPath } from "../../../core/adapters/blob-fs"
import { runBlobsGc } from "../../../core/application/blobs/gc"
import { createBlobFixture, MIME_PDF, mustAcquire } from "./blob-fixture"

export async function caseTwoManifestsSharedBlobGc(): Promise<void> {
  const fx = await createBlobFixture({ seed: 121 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_21:1" })
    const shared = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode('{"schema":"cs.extraction.doc/1"}'), {
      mime: "application/json",
      maxBytes: 1024,
    })
    const pdf1 = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("%PDF-1"), { mime: MIME_PDF, maxBytes: 1024 })
    const pdf2 = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("%PDF-2"), { mime: MIME_PDF, maxBytes: 1024 })
    const [srcId, docId, dv1, dv2] = [fx.idGen.next("src"), fx.idGen.next("doc"), fx.idGen.next("dv"), fx.idGen.next("dv")]

    await fx.store.writer.write((db) => {
      const now = fx.clock.now().toISOString()
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 's', '{}', ?)").run(fx.scope.workspaceId, srcId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'm.pdf', ?)").run(fx.scope.workspaceId, docId, srcId, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, manifest_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 6, 'superseded', ?)").run(fx.scope.workspaceId, dv1, docId, pdf1.sha256, shared.sha256, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, manifest_sha256, size_bytes, state, created_at) values (?, ?, ?, 2, ?, ?, 6, 'published', ?)").run(fx.scope.workspaceId, dv2, docId, pdf2.sha256, shared.sha256, now)
    })
    await fx.leases.release("blobs", lease.ownerId, lease.epoch)

    const gc = (ownerId: string) =>
      runBlobsGc({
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

    await fx.store.writer.write((db) => {
      db.prepare("update document_version set manifest_sha256 = null where workspace_id = ? and id = ?").run(fx.scope.workspaceId, dv1)
    })
    await gc("job_gc_21a:1")
    expect(await fx.blobs.exists(fx.scope, shared.sha256)).toBe(true)

    await fx.store.writer.write((db) => {
      db.prepare("update document_version set manifest_sha256 = null where workspace_id = ? and id = ?").run(fx.scope.workspaceId, dv2)
    })
    expect((await gc("job_gc_21b:1")).deleted).toBe(1)
    expect(await fx.blobs.exists(fx.scope, shared.sha256)).toBe(false)
  } finally {
    fx.cleanup()
  }
}

export async function caseInBatchCallbackAndRollback(): Promise<void> {
  const fx = await createBlobFixture({ seed: 122 })
  try {
    const lease = await mustAcquire(fx.leases, { name: "blobs", ownerId: "job_22:1" })
    const ref = await fx.blobs.put(fx.scope, lease, new TextEncoder().encode("inbatch-rollback"), { mime: MIME_PDF, maxBytes: 1024 })
    const tmbId = fx.idGen.next("tmb")
    await fx.store.writer.write((db) => {
      const now = fx.clock.now().toISOString()
      db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, compaction, deleted_at) values (?, ?, 'document', 'doc_22', 'pending', ?)").run(fx.scope.workspaceId, tmbId, now)
      db.prepare("insert into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)").run(fx.scope.workspaceId, tmbId, ref.sha256)
    })

    const seenOnThrow: string[] = []
    await expect(
      fx.blobs.deleteUnreferenced(lease, [ref.sha256], {
        inBatch: (cleared) => { seenOnThrow.push(...cleared); throw new Error("inBatch-boom") },
      }),
    ).rejects.toThrow("inBatch-boom")
    expect(seenOnThrow).toEqual([tmbId])
    expect(await fx.blobs.exists(fx.scope, ref.sha256)).toBe(true)
    expect(existsSync(blobObjectPath(fx.tmp, fx.scope.workspaceId, ref.sha256))).toBe(true)

    const seenOnOk: string[] = []
    expect(
      await fx.blobs.deleteUnreferenced(lease, [ref.sha256], { inBatch: (cleared) => { seenOnOk.push(...cleared) } }),
    ).toEqual({ deleted: 1, kept: 0 })
    expect(seenOnOk).toEqual([tmbId])
    expect(await fx.blobs.exists(fx.scope, ref.sha256)).toBe(false)
  } finally {
    fx.cleanup()
  }
}
