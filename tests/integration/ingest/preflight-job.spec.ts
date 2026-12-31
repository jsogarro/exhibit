import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import type { LeaseStore } from "../../../core/application/ports/lease"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import {
  createFastDeterministicPdfProcessor,
  createFastDeterministicSandboxRunner,
  createSimpleStage1Transport,
  drainWorkerJobs,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("ingest/preflight-job", () => {
  it("AC-24: a duplicate found at publish moves the inbox item to duplicate and zeroes reserved_bytes and written_bytes in its transaction", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-dup-publish-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Race To Publish PDF"])
    const pdfSha = sha256Hex(pdf)
    const pageMap = new Map<string, readonly string[]>([[pdfSha, ["Race To Publish PDF"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Race Chart",
          title_printed: true,
          summary: "Summary",
          key_figures: ["5%"],
          box_2d: [100, 100, 400, 700],
        },
      ]),
    )

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      // Ingest and publish document A first
      await uploadPdfViaHttp({
        container,
        filename: "doc-a.pdf",
        bytes: pdf,
        idempotencyKey: "dup-pub-a-00000001",
      })
      await drainWorkerJobs(container)

      // Now simulate document B (different locator, same pdf_sha256) that raced past preflight and reached ingest.publish_version
      const db = new BetterSqlite3(path.join(dir, "catalog.db"))
      let docAId: string
      const docBId = container.idGen.next("doc")
      const dvBId = container.idGen.next("dv")
      const upBId = container.idGen.next("up")
      try {
        const docA = db.prepare("select id, source_id from document limit 1").get() as { id: string; source_id: string }
        docAId = docA.id
        const nowIso = clock.now().toISOString()
        db.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'doc-b.pdf', ?)")
          .run(prep.defaultWorkspaceId, docBId, docA.source_id, nowIso)
        db.prepare(
          `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at)
           values (?, ?, ?, 1, ?, ?, 1, 'staged', ?)`,
        ).run(prep.defaultWorkspaceId, dvBId, docBId, pdfSha, pdf.byteLength, nowIso)
        db.prepare(
          `insert into inbox_item (workspace_id, id, source_id, locator, filename, size_bytes, sha256, state, document_id, document_version_id, reserved_bytes, written_bytes, reserved_at, created_at, updated_at)
           values (?, ?, ?, 'doc-b.pdf', 'doc-b.pdf', ?, ?, 'ingesting', ?, ?, 500000, 120000, ?, ?, ?)`,
        ).run(prep.defaultWorkspaceId, upBId, docA.source_id, pdf.byteLength, pdfSha, docBId, dvBId, nowIso, nowIso, nowIso)
      } finally {
        db.close()
      }

      const scope = { workspaceId: prep.defaultWorkspaceId, actor: { kind: "system" as const, component: "test" }, requestId: "req-dup-pub" }
      await container.jobs.enqueue(scope, {
        type: "ingest.publish_version",
        idempotencyKey: `publish:${dvBId}`,
        payloadJson: JSON.stringify({ documentId: docBId, documentVersionId: dvBId, inboxItemId: upBId }),
      })
      await drainWorkerJobs(container)

      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const inboxB = dbAfter
          .prepare("select state, duplicate_of_document_id, reserved_bytes, written_bytes from inbox_item where id = ?")
          .get(upBId) as { state: string; duplicate_of_document_id: string | null; reserved_bytes: number; written_bytes: number }
        expect(inboxB.state).toBe("duplicate")
        expect(inboxB.duplicate_of_document_id).toBe(docAId)
        expect(inboxB.reserved_bytes).toBe(0)
        expect(inboxB.written_bytes).toBe(0)
      } finally {
        dbAfter.close()
      }
    } finally {
      await container.close()
    }
  })

  it("ingest: the preflight job puts the PDF blob under the blobs lease and creates the document and version; a 100-page fake ingest makes at most ceil(100/N) + 2 blobs acquires", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blobs-bound-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pageCount = 100
    const batchHoldSize = 10 // N = 10 => at most ceil(100/10) + 2 = 12 acquires
    const pageTexts = Array.from({ length: pageCount }, (_, i) => `Bound Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    const idGen = createNodeIdGen(clock)
    const catStore = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const rawLeases = createSqliteLeaseStore({ writer: catStore.writer, clock })
    let blobsAcquires = 0
    const countingLeases: LeaseStore = {
      acquire(name, ownerId, ttlMs) {
        if (name === "blobs") blobsAcquires += 1
        return rawLeases.acquire(name, ownerId, ttlMs)
      },
      renew: (...args) => rawLeases.renew(...args),
      release: (name, ownerId, epoch) => rawLeases.release(name, ownerId, epoch),
    }

    const transport = createSimpleStage1Transport((_req, idx) =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Bound Chart ${String(idx + 1)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["1%"],
          box_2d: [100, 100, 400, 700],
        },
      ]),
    )

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20" }).config, {
      clock,
      idGen,
      role: "worker",
      leases: countingLeases,
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "bound-100.pdf",
        bytes: pdf,
        idempotencyKey: "bound-100p-0000001",
      })
      await drainWorkerJobs(container)

      const maxAllowed = Math.ceil(pageCount / batchHoldSize) + 2
      expect(blobsAcquires).toBeGreaterThanOrEqual(2)
      expect(blobsAcquires).toBeLessThanOrEqual(maxAllowed)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect(db.prepare("select count(*) as c from document").get()).toEqual({ c: 1 })
        expect(db.prepare("select count(*) as c from document_version where state = 'published'").get()).toEqual({ c: 1 })
        expect(db.prepare("select count(*) as c from page where status = 'ok'").get()).toEqual({ c: 100 })
      } finally {
        db.close()
      }
    } finally {
      await container.close()
      catStore.close()
    }
  }, 60_000)

  it("enqueues extraction transactionally with preflight commit and reconciles replayed preflight after inbox file removal", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-preflight-reconcile-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Preflight Crash Recovery Page 1"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Preflight Crash Recovery Page 1"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        { kind: "chart", title: "Recovered Preflight Chart", title_printed: true, summary: "Summary", key_figures: ["3%"], box_2d: [100, 100, 400, 700] },
      ]),
    )

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      {
        clock,
        role: "worker",
        sandbox: createFastDeterministicSandboxRunner(),
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: transport,
      },
    )

    try {
      const up = await uploadPdfViaHttp({
        container,
        filename: "crash-preflight.pdf",
        bytes: pdf,
        idempotencyKey: "f5-preflight-rec-001",
      })
      expect(up.status).toBe(202)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const preflightJob = db1
        .prepare("select id, payload_json from job where type = 'ingest.preflight' limit 1")
        .get() as { id: string; payload_json: string }
      db1.close()
      const payload = JSON.parse(preflightJob.payload_json) as Parameters<NonNullable<typeof container.services.ingest>["runPreflightJob"]>[1]

      // 1. Call ingest.runPreflightJob directly (simulating a worker crash right AFTER preflight commits + deletes inbox file, BEFORE stage1.runPreflight returns)
      const outcome1 = await container.services.ingest?.runPreflightJob(
        { workspaceId: prep.defaultWorkspaceId, leaseOwner: "w-crashed:1", requestId: preflightJob.id },
        payload,
      )
      expect(outcome1?.kind).toBe("created")
      expect(outcome1?.documentVersionId).toBeTruthy()

      // Extraction job MUST already exist atomically from finalizePreflightInTx!
      const dbAfterTx = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const extractCount = (
        dbAfterTx
          .prepare("select count(*) as c from job where type = 'ingest.extract_version'")
          .get() as { c: number }
      ).c
      dbAfterTx.close()
      expect(extractCount).toBe(1)

      // 2. Now replay the reaped ingest.preflight job via normal worker drain (inbox file is already gone!)
      // Must reconcile cleanly without throwing inbox_file_missing and publish the document.
      await drainWorkerJobs(container)

      const dbFinal = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect(dbFinal.prepare("select state from job where id = ?").get(preflightJob.id)).toEqual({ state: "succeeded" })
        expect(dbFinal.prepare("select state from document_version limit 1").get()).toEqual({ state: "published" })
        expect(dbFinal.prepare("select count(*) as c from job where state in ('failed', 'dead')").get()).toEqual({ c: 0 })
      } finally {
        dbFinal.close()
      }
    } finally {
      await container.close()
    }
  })
})
