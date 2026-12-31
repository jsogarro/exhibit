import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { sweepInboxOrphans } from "../../../core/application/ingest/inbox"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"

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

describe("purge/in-flight-jobs", () => {
  it("AC-36: trashing a document while ingest.extract_pages runs cancels it at its next checkpoint, so publish never runs and nothing is indexed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const principal = await container.localPrincipal.getLocalPrincipal()
      const srcId = container.idGen.next("src")
      const docId = container.idGen.next("doc")
      const dvId = container.idGen.next("dv")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 inflight-extract")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put({ workspaceId: wsId, actor: { kind: "user", userId: usrId }, requestId: "seed" }, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T>; readOnly: <T>(fn: (db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } }) => T) => T } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'inflight.pdf', 'Inflight', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'extracting', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "if1" }
      const { job: leasedJob } = await container.jobs.enqueue(scope, {
        type: "ingest.extract_pages",
        idempotencyKey: `ep:${dvId}`,
        payloadJson: JSON.stringify({ documentId: docId, documentVersionId: dvId, pages: [1] }),
      })
      const claimed = await container.jobs.claim("w1", ["ingest.extract_pages"], 60_000)
      expect(claimed?.id).toBe(leasedJob.id)

      const { job: queuedJob } = await container.jobs.enqueue(scope, {
        type: "ingest.publish_version",
        idempotencyKey: `pub:${dvId}`,
        payloadJson: JSON.stringify({ documentId: docId, documentVersionId: dvId }),
      })

      // Trash the document
      await must(container.services.deletion).trashDocument(principal, docId, { requestId: "trash-if1" })

      // Leased job has cancel_requested_at set; queued job goes straight to canceled on claim (or already canceled)
      const jobStates = writer.readOnly((db) => ({
        leasedCancel: (db.prepare("select cancel_requested_at from job where workspace_id = ? and id = ?").get(wsId, leasedJob.id) as { cancel_requested_at: string | null }).cancel_requested_at,
        queuedRow: db.prepare("select state, cancel_requested_at from job where workspace_id = ? and id = ?").get(wsId, queuedJob.id) as { state: string; cancel_requested_at: string | null },
      }))
      expect(jobStates.leasedCancel).not.toBeNull()
      // Claiming a queued job with cancel_requested_at moves it straight to canceled
      const shouldBeNull = await container.jobs.claim("w2", ["ingest.publish_version"], 60_000)
      expect(shouldBeNull).toBeNull()
      const finalQueued = writer.readOnly((db) =>
        db.prepare("select state from job where workspace_id = ? and id = ?").get(wsId, queuedJob.id) as { state: string },
      )
      expect(finalQueued.state).toBe("canceled")

      // index.reconcile skips trashed documents
      const rec = await must(container.services.index).reconcile(scope)
      expect(rec.added).toBe(0)
      expect((await container.searchIndex.listDocIds()).ids).toEqual([])
    } finally {
      await container.close()
    }
  })

  it("AC-36: a publish paused before beforeFlip when the document is trashed leaves no index doc of the document, and the flip is refused", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "race-pub" }
      const srcId = container.idGen.next("src")
      const docId = container.idGen.next("doc")
      const dvId = container.idGen.next("dv")
      const itmId = container.idGen.next("itm")
      const itvId = container.idGen.next("itv")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 race-pub")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T>; readOnly: <T>(fn: (db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } }) => T) => T } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'race.pdf', 'Race', ?, ?)").run(wsId, docId, srcId, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'staged', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
           values (?, ?, ?, ?, 1, 1, 'chart', 'Trashed Race Chart', 1, 's', 'trashed race', 'stage1', 'staged', ?)`,
        ).run(wsId, itvId, itmId, dvId, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      await expect(
        container.publish.publishVersion(scope, { documentVersionId: dvId, ownerId: "pub:1" }),
      ).rejects.toThrow(/document_trashed/)

      // No index doc, no pointer flip, no index.vectors job
      expect((await container.searchIndex.listDocIds()).ids).toEqual([])
      const state = writer.readOnly((db) => ({
        pubVer: (db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(wsId, docId) as { published_version_id: string | null }).published_version_id,
        vecJobs: (db.prepare("select count(*) as c from job where workspace_id = ? and type = 'index.vectors'").get(wsId) as { c: number }).c,
      }))
      expect(state.pubVer).toBeNull()
      expect(state.vecJobs).toBe(0)
    } finally {
      await container.close()
    }
  })

  it("AC-36: restore re-enqueues index jobs for the published version only", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const principal = await container.localPrincipal.getLocalPrincipal()
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "seed" }
      const srcId = container.idGen.next("src")
      const docId = container.idGen.next("doc")
      const pubDvId = container.idGen.next("dv")
      const stagedDvId = container.idGen.next("dv")
      const pdf1 = new TextEncoder().encode("%PDF-1.4 pub-v1")
      const pdf2 = new TextEncoder().encode("%PDF-1.4 staged-v2")
      const sha1 = createHash("sha256").update(pdf1).digest("hex")
      const sha2 = createHash("sha256").update(pdf2).digest("hex")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(scope, must(lease), pdf1, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await container.blobs.put(scope, must(lease), pdf2, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T>; readOnly: <T>(fn: (db: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } }) => T) => T } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'two.pdf', 'Two', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, pubDvId, docId, sha1, pdf1.byteLength, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 2, ?, ?, 'extracting', ?)").run(wsId, stagedDvId, docId, sha2, pdf2.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(pubDvId, wsId, docId)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      await must(container.services.deletion).trashDocument(principal, docId, { requestId: "tr" })
      await must(container.services.deletion).restoreDocument(principal, docId, { requestId: "re" })

      const idxJobs = writer.readOnly((db) =>
        db.prepare("select type, payload_json from job where workspace_id = ? and type in ('index.keyword', 'index.vectors')").all(wsId),
      ) as { type: string; payload_json: string }[]
      expect(idxJobs.length).toBeGreaterThanOrEqual(1)
      for (const j of idxJobs) {
        const payload = JSON.parse(j.payload_json) as { documentVersionId: string }
        expect(payload.documentVersionId).toBe(pubDvId)
        expect(payload.documentVersionId).not.toBe(stagedDvId)
      }
    } finally {
      await container.close()
    }
  })

  it("AC-36: ?purge=true during ingest.extract_pages or index.vectors waits for the doc lease and removes everything the job wrote", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leaseEvents: { action: string; name: string; ownerId: string }[] = []
    const leases = createSqliteLeaseStore({
      writer: store.writer,
      clock,
      onLeaseEvent: (e) => { leaseEvents.push({ action: e.action, name: e.name, ownerId: e.ownerId }) },
    })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const docLeaseName = `doc:${wsId}:${docId}`
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'wait.pdf', 'Wait', ?)").run(wsId, docId, srcId, now)
      })

      const jobDocLease = await leases.acquire(docLeaseName, "extract-job:1", 60_000)
      expect(jobDocLease).not.toBeNull()

      const purgePromise = runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))),
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:wait-doc", deletedBy: prepared.localUserId },
      )

      await new Promise((r) => setTimeout(r, 40))
      expect(leaseEvents.some((e) => e.ownerId === "purge:wait-doc" && e.name === docLeaseName && e.action === "acquire")).toBe(false)

      await leases.release(docLeaseName, "extract-job:1", must(jobDocLease).epoch)
      const res = await purgePromise
      expect(res.tombstoneId).toMatch(/^tmb_/)

      const relIdx = leaseEvents.findIndex((e) => e.ownerId === "extract-job:1" && e.action === "release")
      const acqIdx = leaseEvents.findIndex((e) => e.ownerId === "purge:wait-doc" && e.name === docLeaseName && e.action === "acquire")
      expect(acqIdx).toBeGreaterThan(relIdx)
    } finally {
      store.close()
    }
  })

  it("AC-36: purge removes the document's inbox/<up_id> file and its jobs' tmp/<job>/ dirs, also after a crash between the purge transaction and the file step", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-5-"))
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
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "files" }
      const srcId = idGen.next("src")
      const doc1 = idGen.next("doc")
      const doc2 = idGen.next("doc")
      const up1 = idGen.next("up")
      const up2 = idGen.next("up")
      const job1 = idGen.next("job")
      const job2 = idGen.next("job")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 file-sweep")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const dv1 = idGen.next("dv")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'd1.pdf', 'D1', ?, ?)").run(wsId, doc1, srcId, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv1, doc1, pdfSha, pdfBytes.byteLength, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'd2.pdf', 'D2', ?)").run(wsId, doc2, srcId, now)
        db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, state, document_id, created_at, updated_at) values (?, ?, ?, 'd1.pdf', 'd1.pdf', 'ready', ?, ?, ?)").run(wsId, up1, srcId, doc1, now, now)
        db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, state, document_id, created_at, updated_at) values (?, ?, ?, 'd2.pdf', 'd2.pdf', 'ingesting', ?, ?, ?)").run(wsId, up2, srcId, doc2, now, now)
        db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.extract_version', 'succeeded', ?, 'k1', ?, ?, ?)").run(wsId, job1, now, JSON.stringify({ documentId: doc1 }), now, now)
        db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.extract_version', 'leased', ?, 'k2', ?, ?, ?)").run(wsId, job2, now, JSON.stringify({ documentId: doc2 }), now, now)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      // Plant inbox files and tmp dirs for both documents
      mkdirSync(path.join(dir, "inbox"), { recursive: true })
      writeFileSync(path.join(dir, "inbox", up1), "victim-inbox")
      writeFileSync(path.join(dir, "inbox", up2), "survivor-inbox")
      mkdirSync(path.join(dir, "tmp", job1), { recursive: true })
      writeFileSync(path.join(dir, "tmp", job1, "page.jpg"), "victim-tmp")
      mkdirSync(path.join(dir, "tmp", job2), { recursive: true })
      writeFileSync(path.join(dir, "tmp", job2, "page.jpg"), "survivor-tmp")

      // Crash between purge blob commit and file sweep (simulating purge killed and forced dead)
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
            onAfterBlobStepBeforeFileSweep: () => { throw new Error("crash_before_file_sweep") },
          },
          { workspaceId: wsId, documentId: doc1, ownerId: "purge:dead", deletedBy: usrId },
        ),
      ).rejects.toThrow("crash_before_file_sweep")

      // Run blobs.gc (without upload.gc) -> must also sweep inbox orphans and tmp dirs (V5A-14)
      await runBlobsGc({
        blobs,
        leases,
        clock,
        ownerId: "gc:sweep",
        leaseTtlMs: 60_000,
        maxWaitMs: 5_000,
        dataRoot: dir,
        isJobActive: (id) => queue.isJobActive(id),
        listTombstoneHashes: () => blobs.listTombstoneBlobHashes(),
        sweepInboxOrphans: () =>
          sweepInboxOrphans(dir, () =>
            Promise.resolve(
              store.writer.readOnly(
                (db) =>
                  new Set(
                    (
                      db
                        .prepare("select id from inbox_item where state in ('receiving', 'hashing', 'needs_approval', 'queued', 'ingesting')")
                        .all() as { id: string }[]
                    ).map((r) => r.id),
                  ),
              ),
            ),
          ),
      })

      expect(existsSync(path.join(dir, "inbox", up1))).toBe(false)
      expect(existsSync(path.join(dir, "tmp", job1))).toBe(false)
      expect(existsSync(path.join(dir, "inbox", up2))).toBe(true)
      expect(existsSync(path.join(dir, "tmp", job2))).toBe(true)

      // Finish job2 so compaction gate can proceed immediately
      await store.writer.write((db) => {
        db.prepare("update job set state = 'succeeded', finished_at = ? where workspace_id = ? and id = ?").run(
          clock.now().toISOString(),
          wsId,
          job2,
        )
      })

      const compactJob = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(compactJob).not.toBeNull()
      const compactRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(compactJob).id}:1`, compactJobId: must(compactJob).id,
      })
      expect(compactRes.status).toBe("done")
    } finally {
      store.close()
    }
  })
})
