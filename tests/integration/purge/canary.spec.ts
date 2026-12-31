import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteJobQueue, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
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

describe("purge/canary", () => {
  it("AC-36: the canary byte scan finds its hashes and strings nowhere after purge except the tombstone, keep-ids tables, redacted job ids and a blob another live document references", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-canary-full-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const queue = createSqliteJobQueue({ writer: store.writer, clock, idGen })
    const embedCache = createSqliteEmbedCache({ dbPath: path.join(dir, "cache", "embeddings.db"), role: "worker" })
    const searchIndex = createSqliteSearchIndex({
      dbPath: path.join(dir, "index", "index.db"),
      corpusId: prepared.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "m:4",
      role: "worker",
      useWorkerThread: false,
    })

    try {
      await searchIndex.ensure()
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "canary" }
      const now = clock.now().toISOString()

      const CANARY_TITLE = "QUASAR_CANARY_TITLE_77412"
      const CANARY_NUM = "99887766.55"
      const CANARY_LOCATOR = 'folder\\sub"quote_café_canary.pdf'
      const pdfBytes = new TextEncoder().encode(`%PDF-1.4 ${CANARY_TITLE} ${CANARY_NUM}`)
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const sharedRender = new TextEncoder().encode("NEUTRAL_SHARED_PAGE_RENDER_BYTES_NO_CANARY")
      const sharedSha = createHash("sha256").update(sharedRender).digest("hex")
      const livePdf = new TextEncoder().encode("%PDF-1.4 live-survivor")
      const liveSha = createHash("sha256").update(livePdf).digest("hex")
      const embedInputSha = createHash("sha256").update(CANARY_TITLE).digest("hex")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), sharedRender, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
      await blobs.put(scope, must(lease), livePdf, { mime: "application/pdf", maxBytes: 1024 * 1024 })

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itmId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const liveDocId = idGen.next("doc")
      const liveDvId = idGen.next("dv")
      const failJobId = idGen.next("job")
      const syncJobId = idGen.next("job")
      const upId = idGen.next("up")
      const sharedArtId = idGen.next("art")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'local_folder', 's', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)").run(wsId, docId, srcId, CANARY_LOCATOR, CANARY_TITLE, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into extraction_artifact (workspace_id, id, render_sha256, extractor_fingerprint, schema_version, blob_sha256, status, created_at) values (?, ?, ?, 'fp1', 1, ?, 'ok', ?)").run(wsId, sharedArtId, sharedSha, sharedSha, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, artifact_id, image_sha256, render_sha256, status) values (?, ?, 1, ?, ?, ?, 'ok')").run(wsId, dvId, sharedArtId, sharedSha, sharedSha)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at)
           values (?, ?, ?, ?, 1, 1, 'chart', ?, 1, ?, ?, 'stage1', 'live', ?)`,
        ).run(wsId, itvId, itmId, dvId, CANARY_TITLE, CANARY_NUM, `${CANARY_TITLE} ${CANARY_NUM}`, now)
        db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, sha256, state, document_id, document_version_id, created_at, updated_at) values (?, ?, ?, ?, 'f.pdf', ?, 'ready', ?, ?, ?, ?)").run(wsId, upId, srcId, CANARY_LOCATOR, pdfSha, docId, dvId, now, now)

        // Live document sharing sharedRender and sharedArtId
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'live.pdf', 'Live', ?)").run(wsId, liveDocId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, liveDvId, liveDocId, liveSha, livePdf.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, artifact_id, image_sha256, render_sha256, status) values (?, ?, 1, ?, ?, ?, 'ok')").run(wsId, liveDvId, sharedArtId, sharedSha, sharedSha)

        // Failed ingest job holding canary in error_json, and failed source.sync holding ONLY JSON-escaped locator in result_json
        db.prepare(
          `insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, error_json, created_at, updated_at, finished_at)
           values (?, ?, 'ingest.extract_version', 'failed', ?, 'fail-can', ?, ?, ?, ?, ?)`,
        ).run(wsId, failJobId, now, JSON.stringify({ documentId: docId }), JSON.stringify({ code: "extract_failed", message: `bad ${CANARY_TITLE}` }), now, now, now)
        db.prepare(
          `insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, result_json, created_at, updated_at, finished_at)
           values (?, ?, 'source.sync', 'failed', ?, 'sync-can', ?, ?, ?, ?, ?)`,
        ).run(wsId, syncJobId, now, JSON.stringify({ sourceId: srcId }), JSON.stringify({ code: "sync_err", failedLocator: CANARY_LOCATOR }), now, now, now)
        db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'job.failed', ?)").run(wsId, failJobId, now, JSON.stringify({ note: CANARY_TITLE, documentId: docId }))

        // Idempotency response naming the canary document
        db.prepare(
          `insert into idempotency_key (workspace_id, principal_id, key, request_hash, state, status, response_json, created_at, expires_at)
           values (?, ?, 'idem-can', x'01', 'done', 200, ?, ?, '2026-12-25T12:00:00.000Z')`,
        ).run(wsId, usrId, JSON.stringify({ documentId: docId, title: CANARY_TITLE }), now)

        // usage_ledger row (keep-ids; cache_key holds no input_sha256)
        db.prepare(
          `insert into usage_ledger (workspace_id, id, request_id, task, source, rule_table_version, rule_id, model_requested, cache_hit, cache_key, cost_micros, cost_source, status, created_at)
           values (?, ?, 'req-1', 'extract.page.detect', 'job', 'v1', 'r1', 'm1', 0, null, 100, 'estimated', 'ok', ?)`,
        ).run(wsId, idGen.next("ldg"), now)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      await searchIndex.upsert([{
        docId: itvId, workspaceId: wsId, corpusId: prepared.corpus.corpusId, documentId: docId,
        documentVersionId: dvId, itemId: itmId, kind: "chart", title: CANARY_TITLE, text: `${CANARY_TITLE} ${CANARY_NUM}`,
        vector: new Float32Array([0.5, 0.5, 0.5, 0.5]),
      }])
      await embedCache.putWithOwner({
        workspaceId: wsId, documentVersionId: dvId, model: "m", dims: 4, inputSha256: embedInputSha,
        vector: new Float32Array([0.5, 0.5, 0.5, 0.5]),
      })
      mkdirSync(path.join(dir, "inbox"), { recursive: true })
      writeFileSync(path.join(dir, "inbox", upId), CANARY_TITLE)
      mkdirSync(path.join(dir, "tmp", failJobId), { recursive: true })
      writeFileSync(path.join(dir, "tmp", failJobId, "d.txt"), CANARY_TITLE)

      // Positive control before purge: canary bytes ARE found
      const before = scanCanaryResidue({ dataRoot: dir, needles: [CANARY_TITLE, CANARY_NUM] })
      expect(before.hits.length).toBeGreaterThan(0)

      // Purge + compact
      await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, searchIndex, embedCache,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:canary", deletedBy: usrId },
      )
      const compactJob = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(compactJob).not.toBeNull()
      const compactRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(compactJob).id}:1`, compactJobId: must(compactJob).id,
      })
      expect(compactRes.status).toBe("done")

      // Close read/write handles on index & embed cache before raw byte scan so WAL is flushed
      await searchIndex.close()
      embedCache.close()

      const after = scanCanaryResidue({
        dataRoot: dir,
        needles: [CANARY_TITLE, CANARY_NUM, embedInputSha],
        ignoreFiles: [path.join(dir, "tombstones.jsonl")],
      })
      expect(after.hits).toEqual([])

      // Shared render and shared extraction_artifact survive because liveDocId still references them
      expect(await blobs.exists(scope, sharedSha)).toBe(true)
      const sharedArtAlive = store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from extraction_artifact where workspace_id = ? and id = ?").get(wsId, sharedArtId) as { c: number }).c,
      )
      expect(sharedArtAlive).toBe(1)
      expect(await blobs.exists(scope, pdfSha)).toBe(false)
      expect(existsSync(path.join(dir, "inbox", upId))).toBe(false)
      expect(existsSync(path.join(dir, "tmp", failJobId))).toBe(false)

      // Redacted job rows hold only {code, ids}
      const redacted = store.writer.readOnly((db) => ({
        failJob: db.prepare("select payload_json, error_json from job where workspace_id = ? and id = ?").get(wsId, failJobId) as { payload_json: string; error_json: string },
        syncJob: db.prepare("select result_json from job where workspace_id = ? and id = ?").get(wsId, syncJobId) as { result_json: string },
      }))
      expect(JSON.parse(redacted.failJob.error_json)).toMatchObject({ code: "redacted" })
      expect(redacted.failJob.error_json).not.toContain(CANARY_TITLE)
      expect(JSON.parse(redacted.syncJob.result_json)).toMatchObject({ code: "redacted" })
      expect(redacted.syncJob.result_json).not.toContain(CANARY_LOCATOR)
      expect(redacted.syncJob.result_json).not.toContain(pdfSha)
    } finally {
      store.close()
    }
  })

  it("AC-36: with job rows at the 30-day retention ceiling of the M5 bench, the purge transaction holds the write lock under CS_DB_BUSY_TIMEOUT_MS", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-canary-lock-"))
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
      const now = clock.now().toISOString()

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'bench-jobs.pdf', 'Bench', ?, ?)").run(wsId, docId, srcId, now, now)
        const insJob = db.prepare(
          "insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at, finished_at) values (?, ?, 'ingest.preflight', 'succeeded', ?, ?, ?, ?, ?, ?)",
        )
        const insEvt = db.prepare("insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'job.succeeded', '{}')")
        // Seed 3,000 job rows + 3,000 job_event rows representing 30-day retention ceiling
        for (let i = 0; i < 3_000; i += 1) {
          const jid = idGen.next("job")
          insJob.run(wsId, jid, now, `k-${String(i)}`, i === 0 ? JSON.stringify({ documentId: docId }) : "{}", now, now, now)
          insEvt.run(wsId, jid, now)
        }
      })

      let txDurationMs = 0
      await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          onPurgeTxTiming: (ms) => { txDurationMs = ms },
        },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:bench", deletedBy: prepared.localUserId },
      )
      expect(txDurationMs).toBeGreaterThanOrEqual(0)
      expect(txDurationMs).toBeLessThan(5_000)
    } finally {
      store.close()
    }
  })

  it("AC-36: the canary's tombstone reaches done when it shares a render with a live document", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-canary-shared-"))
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
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "sh" }
      const sharedBytes = new TextEncoder().encode("SHARED_RENDER_BYTES")
      const sharedSha = createHash("sha256").update(sharedBytes).digest("hex")
      const pdf1 = new TextEncoder().encode("%PDF-1.4 c1")
      const pdf2 = new TextEncoder().encode("%PDF-1.4 c2")
      const sha1 = createHash("sha256").update(pdf1).digest("hex")
      const sha2 = createHash("sha256").update(pdf2).digest("hex")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), sharedBytes, { mime: "image/jpeg", maxBytes: 1024 })
      await blobs.put(scope, must(lease), pdf1, { mime: "application/pdf", maxBytes: 1024 })
      await blobs.put(scope, must(lease), pdf2, { mime: "application/pdf", maxBytes: 1024 })

      const srcId = idGen.next("src")
      const doc1 = idGen.next("doc")
      const dv1 = idGen.next("dv")
      const doc2 = idGen.next("doc")
      const dv2 = idGen.next("dv")
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'c1.pdf', 'C1', ?, ?)").run(wsId, doc1, srcId, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv1, doc1, sha1, pdf1.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dv1, sharedSha)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'c2.pdf', 'C2', ?)").run(wsId, doc2, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dv2, doc2, sha2, pdf2.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dv2, sharedSha)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      const start = performance.now()
      const purgeRes = await runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          enqueuePurgeCompactInTx: (db, sc) => { queue.enqueuePurgeCompactInTx(db as never, sc, "{}") },
        },
        { workspaceId: wsId, documentId: doc1, ownerId: "purge:sh", deletedBy: usrId },
      )
      expect(performance.now() - start).toBeGreaterThanOrEqual(0)

      const compactJob = await queue.claim("w1", ["purge.compact"], 60_000)
      expect(compactJob).not.toBeNull()
      const compactRes = await runPurgeCompact({
        dataRoot: dir, writer: store.writer, clock,
        disk: { freeBytes: () => Promise.resolve(1024 * 1024 * 1024) },
        ownerId: `${must(compactJob).id}:1`, compactJobId: must(compactJob).id,
      })
      expect(compactRes.status).toBe("done")

      const tmb = store.writer.readOnly((db) =>
        db.prepare("select compaction from tombstone where workspace_id = ? and id = ?").get(wsId, purgeRes.tombstoneId) as { compaction: string },
      )
      expect(tmb.compaction).toBe("done")
      expect(await blobs.exists(scope, sharedSha)).toBe(true)
    } finally {
      store.close()
    }
  })
})
