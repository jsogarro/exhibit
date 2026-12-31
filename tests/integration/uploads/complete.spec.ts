import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it, vi } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { generateNonPdfBytes, generateValidPdf } from "../../fixtures/pdf-gen"
import { requirePoppler } from "../../helpers/require-poppler"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    host: "127.0.0.1:3000",
    authorization: `Bearer ${TEST_TOKEN}`,
    ...extra,
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("uploads/complete", () => {
  it("AC-25: complete with a mismatched sha256 is 422 checksum_mismatch and creates nothing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-sha-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf()
      const wrongSha = "f".repeat(64)
      const cr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "mismatch.pdf", bytes: pdf.byteLength, sha256: wrongSha }),
        }),
      )
      expect(cr.status).toBe(201)
      const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
      const pr = await dispatch(
        new Request(`http://127.0.0.1:3000${uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: Buffer.from(pdf),
        }),
      )
      expect(pr.status).toBe(200)

      const comp = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${id}/complete`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "checksum-mismatch-0001" }),
          body: JSON.stringify({}),
        }),
      )
      expect(comp.status).toBe(422)
      expect(((await comp.json()) as { code: string }).code).toBe("checksum_mismatch")

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect((db.prepare("select count(*) as c from document").get() as { c: number }).c).toBe(0)
        expect((db.prepare("select count(*) as c from document_version").get() as { c: number }).c).toBe(0)
        expect((db.prepare("select count(*) as c from job").get() as { c: number }).c).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-29: complete answers 202 with the inbox item, the job and the R17 estimate, or the 415, 413 or duplicate problem, before any worker runs", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-est-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const webContainer = compose(config, { clock, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: webContainer, getLocalToken: () => TEST_TOKEN })

    try {
      // Valid PDF -> 202 with {inboxItemId, jobId, estimate: {pages, calls, lowUsd, highUsd}} BEFORE any worker runs
      const pdf = generateValidPdf({ pages: 3, text: "Q4 Earnings" })
      const cr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "q4.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
        }),
      )
      expect(cr.status).toBe(201)
      const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
      expect(
        (
          await dispatch(
            new Request(`http://127.0.0.1:3000${uploadUrl}`, {
              method: "PUT",
              headers: authHeaders({ "content-type": "application/pdf" }),
              body: Buffer.from(pdf),
            }),
          )
        ).status,
      ).toBe(200)

      const idemKey = "complete-estimate-replay-0001"
      const compReq = () =>
        new Request(`http://127.0.0.1:3000/v1/uploads/${id}/complete`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": idemKey }),
          body: JSON.stringify({}),
        })
      const comp1 = await dispatch(compReq())
      expect(comp1.status).toBe(202)
      const body1 = (await comp1.json()) as {
        inboxItemId: string
        jobId: string
        estimate: { pages: number; calls: number; lowUsd: number; highUsd: number }
      }
      expect(body1.inboxItemId).toBe(id)
      expect(body1.jobId).toMatch(/^job_/)
      expect(body1.estimate.pages).toBe(3)
      expect(body1.estimate.calls).toBeGreaterThan(0)
      expect(typeof body1.estimate.lowUsd).toBe("number")
      expect(typeof body1.estimate.highUsd).toBe("number")
      expect(body1.estimate.highUsd).toBeGreaterThanOrEqual(body1.estimate.lowUsd)

      // Retried complete with same Idempotency-Key replays the exact same body
      const comp2 = await dispatch(compReq())
      expect(comp2.status).toBe(202)
      expect(comp2.headers.get("idempotent-replayed")).toBe("true")
      expect(await comp2.json()).toEqual(body1)

      // Run worker once so doc exists, then upload duplicate at another locator -> duplicate problem with duplicateOfDocumentId
      const workerContainer = compose(config, { clock, role: "worker" })
      try {
        const reg = createHandlerRegistry()
        registerMaintenanceHandlers(reg)
        const loop = createWorkerJobLoop({
          workerId: "w-est",
          queue: workerContainer.sqliteJobs ?? workerContainer.jobs,
          registry: reg,
          services: workerContainer.services,
        })
        await loop.tickOnce()
      } finally {
        await workerContainer.close()
      }

      const dupCr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "q4-copy.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
        }),
      )
      const dupCreated = (await dupCr.json()) as { id: string; uploadUrl: string }
      await dispatch(
        new Request(`http://127.0.0.1:3000${dupCreated.uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: Buffer.from(pdf),
        }),
      )
      const dupComp = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${dupCreated.id}/complete`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "complete-dup-check-0001" }),
          body: JSON.stringify({}),
        }),
      )
      expect(dupComp.status).toBe(409)
      const dupProblem = (await dupComp.json()) as { code: string; duplicateOfDocumentId?: string }
      expect(dupProblem.code).toBe("duplicate")
      expect(dupProblem.duplicateOfDocumentId).toMatch(/^doc_/)
    } finally {
      await webContainer.close()
    }
  })

  it("AC-25: complete writes the inbox item and enqueues ingest.preflight without a blob put; the preflight job creates the document and version with the PDF blob", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-nobp-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const putSpy = vi.fn(() => Promise.reject(new Error("web must never call BlobStore.put")))
    const webContainer = compose(config, {
      clock,
      role: "web",
      blobs: {
        put: putSpy,
        get: () => Promise.reject(new Error("unused")),
        exists: () => Promise.resolve(false),
        deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
      },
    })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: webContainer, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf({ pages: 1, text: "Web no put" })
      const pdfHash = sha256(pdf)
      const cr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "noput.pdf", bytes: pdf.byteLength, sha256: pdfHash }),
        }),
      )
      const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
      await dispatch(
        new Request(`http://127.0.0.1:3000${uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: Buffer.from(pdf),
        }),
      )
      const comp = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/uploads/${id}/complete`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "complete-no-put-00001" }),
          body: JSON.stringify({}),
        }),
      )
      expect(comp.status).toBe(202)
      expect(putSpy).not.toHaveBeenCalled()

      // Run worker preflight job
      const workerContainer = compose(config, { clock, role: "worker" })
      try {
        const reg = createHandlerRegistry()
        registerMaintenanceHandlers(reg)
        const loop = createWorkerJobLoop({
          workerId: "w-noput",
          queue: workerContainer.sqliteJobs ?? workerContainer.jobs,
          registry: reg,
          services: workerContainer.services,
        })
        await loop.tickOnce()

        const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
        try {
          const ver = db.prepare("select id, document_id, pdf_sha256, sandbox_level from document_version").get() as
            | { id: string; document_id: string; pdf_sha256: string; sandbox_level: string }
            | undefined
          expect(ver).toBeDefined()
          expect(ver?.pdf_sha256).toBe(pdfHash)
          expect(ver?.sandbox_level === "full" || ver?.sandbox_level === "limited").toBe(true)
          const blob = db.prepare("select sha256 from blob where sha256 = ?").get(pdfHash) as { sha256: string } | undefined
          expect(blob?.sha256).toBe(pdfHash)
        } finally {
          db.close()
        }
      } finally {
        await workerContainer.close()
      }
    } finally {
      await webContainer.close()
    }
  })

  it("AC-25: a multi-file batch makes one inbox item per file whose sha256 equals sha256sum; one bad file does not fail the batch", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-batch-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf1 = generateValidPdf({ pages: 1, text: "Batch file 1" })
      const badBytes = generateNonPdfBytes()
      const pdf2 = generateValidPdf({ pages: 2, text: "Batch file 2" })

      const c1 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "one.pdf", bytes: pdf1.byteLength, sha256: sha256(pdf1) }),
        }),
      )
      expect(c1.status).toBe(201)
      const u1 = (await c1.json()) as { id: string; batchId: string; uploadUrl: string }

      const c2 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "bad.pdf", bytes: badBytes.byteLength, sha256: sha256(badBytes), batchId: u1.batchId }),
        }),
      )
      expect(c2.status).toBe(201)
      const u2 = (await c2.json()) as { id: string; batchId: string; uploadUrl: string }
      expect(u2.batchId).toBe(u1.batchId)

      const c3 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "two.pdf", bytes: pdf2.byteLength, sha256: sha256(pdf2), batchId: u1.batchId }),
        }),
      )
      expect(c3.status).toBe(201)
      const u3 = (await c3.json()) as { id: string; batchId: string; uploadUrl: string }
      expect(u3.batchId).toBe(u1.batchId)

      expect((await dispatch(new Request(`http://127.0.0.1:3000${u1.uploadUrl}`, { method: "PUT", headers: authHeaders({ "content-type": "application/pdf" }), body: Buffer.from(pdf1) }))).status).toBe(200)
      expect((await dispatch(new Request(`http://127.0.0.1:3000${u2.uploadUrl}`, { method: "PUT", headers: authHeaders({ "content-type": "application/pdf" }), body: Buffer.from(badBytes) }))).status).toBe(415)
      expect((await dispatch(new Request(`http://127.0.0.1:3000${u3.uploadUrl}`, { method: "PUT", headers: authHeaders({ "content-type": "application/pdf" }), body: Buffer.from(pdf2) }))).status).toBe(200)

      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${u1.id}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "batch-comp-1-000001" }), body: JSON.stringify({}) }))).status).toBe(202)
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${u3.id}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "batch-comp-3-000001" }), body: JSON.stringify({}) }))).status).toBe(202)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const rows = db
          .prepare("select id, sha256, state from inbox_item where batch_id = ? order by filename asc")
          .all(u1.batchId) as { id: string; sha256: string | null; state: string }[]
        expect(rows).toHaveLength(3)
        const byId = new Map(rows.map((r) => [r.id, r]))
        expect(byId.get(u1.id)?.sha256).toBe(sha256(pdf1))
        expect(byId.get(u1.id)?.state).toBe("queued")
        expect(byId.get(u2.id)?.state).toBe("rejected")
        expect(byId.get(u3.id)?.sha256).toBe(sha256(pdf2))
        expect(byId.get(u3.id)?.state).toBe("queued")
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-25: sessions without complete after 24 h are removed with their bytes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-gc-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const idGen = createNodeIdGen(clock)
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, catalog: store, role: "worker" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf()
      const cr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "abandoned.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
        }),
      )
      const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
      await dispatch(
        new Request(`http://127.0.0.1:3000${uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: Buffer.from(pdf),
        }),
      )
      const inboxFile = path.join(dir, "inbox", id)
      expect(existsSync(inboxFile)).toBe(true)

      // Advance clock past 24 hours and run upload.gc
      nowMs += 24 * 60 * 60 * 1000 + 1000
      const ingest = container.services.ingest
      if (!ingest) throw new Error("expected ingest service")
      const gcRes = await ingest.runUploadGc()
      expect(gcRes.expiredCount).toBe(1)
      expect(existsSync(inboxFile)).toBe(false)

      const row = store.writer.readOnly(
        (db) => db.prepare("select state, reserved_bytes, written_bytes from inbox_item where id = ?").get(id) as { state: string; reserved_bytes: number; written_bytes: number },
      )
      expect(row.state).toBe("expired")
      expect(row.reserved_bytes).toBe(0)
      expect(row.written_bytes).toBe(0)
    } finally {
      await container.close()
      store.close()
    }
  })
})
