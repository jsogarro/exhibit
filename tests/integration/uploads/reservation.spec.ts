import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createPopplerPdfProcessor } from "../../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../../../core/adapters/pdf-poppler/sandbox"
import { runRenderStep } from "../../../core/application/ingest/render-step"
import type { PdfProcessor } from "../../../core/application/ports/pdf"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { DiskSpace } from "../../../core/domain/disk"
import type { Id } from "../../../core/domain/ids"
import { TERMINAL_INBOX_STATES } from "../../../core/domain/ingest/inbox-state"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { generateValidPdf } from "../../fixtures/pdf-gen"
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

describe("uploads/reservation", () => {
  it("AC-24: with the threshold just above one upload's need, two concurrent uploads admit one and reject the other with the disk code", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-resv-concurrent-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfA = generateValidPdf({ pages: 2, text: "Document Alpha" })
    const pdfB = generateValidPdf({ pages: 2, text: "Document Beta" })
    const minFreeDiskBytes = 1024 * 1024 * 1024 // 1 GiB
    const oneNeed = 3 * pdfA.byteLength + 2 * 262_144
    // Free space is just above 1 GiB so one upload fits and the second drops effective free below 1 GiB
    const freeBytes = minFreeDiskBytes + Math.floor(oneNeed / 2)
    const disk: DiskSpace = {
      freeBytes: () => Promise.resolve(freeBytes),
      readMountTable: () => Promise.resolve(null),
    }
    const config = loadConfig({ CS_DATA_ROOT: dir }).config

    // Two independent connections (two compose containers sharing catalog.db)
    const c1 = compose(config, { clock, disk })
    const c2 = compose(config, { clock, disk })
    const d1 = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: c1, getLocalToken: () => TEST_TOKEN })
    const d2 = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: c2, getLocalToken: () => TEST_TOKEN })

    try {
      const uploadOne = async (dispatch: (r: Request) => Promise<Response>, name: string, bytes: Uint8Array) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: name, bytes: bytes.byteLength, sha256: sha256(bytes) }),
          }),
        )
        expect(cr.status).toBe(201)
        const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
        const pr = await dispatch(
          new Request(`http://127.0.0.1:3000${uploadUrl}`, {
            method: "PUT",
            headers: authHeaders({ "content-type": "application/pdf" }),
            body: Buffer.from(bytes),
          }),
        )
        expect(pr.status).toBe(200)
        return id
      }

      const id1 = await uploadOne(d1, "alpha.pdf", pdfA)
      const id2 = await uploadOne(d2, "beta.pdf", pdfB)

      const [res1, res2] = await Promise.all([
        d1(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id1}/complete`, {
            method: "POST",
            headers: authHeaders({
              "content-type": "application/json",
              "idempotency-key": "resv-concurrent-a-00001",
            }),
            body: JSON.stringify({}),
          }),
        ),
        d2(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id2}/complete`, {
            method: "POST",
            headers: authHeaders({
              "content-type": "application/json",
              "idempotency-key": "resv-concurrent-b-00001",
            }),
            body: JSON.stringify({}),
          }),
        ),
      ])

      const statuses = [res1.status, res2.status].toSorted((a, b) => a - b)
      expect(statuses).toEqual([202, 507])
      const rejected = res1.status === 507 ? res1 : res2
      expect(((await rejected.json()) as { code: string }).code).toBe("disk_full")
    } finally {
      await c1.close()
      await c2.close()
    }
  })

  it("AC-24: the check floors reserved_bytes − written_bytes at 0", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-resv-floor-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })

    const pdf = generateValidPdf({ pages: 1, text: "Floor check" })
    const minFree = 1024 * 1024 * 1024
    // Free disk is 100 KiB BELOW threshold; an in-flight item with written_bytes >> reserved_bytes must NOT create negative debt that lets this pass
    const disk: DiskSpace = {
      freeBytes: () => Promise.resolve(minFree - 100 * 1024),
      readMountTable: () => Promise.resolve(null),
    }
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, disk })

    const db = new BetterSqlite3(path.join(dir, "catalog.db"))
    try {
      const nowIso = clock.now().toISOString()
      const srcId = "src_01ARZ3NDEKTSV4RRFFQ69G5FAV"
      db.prepare(
        `insert into source (workspace_id, id, kind, name, config_json, created_at)
         values (?, ?, 'upload', 'uploads', '{}', ?)`,
      ).run(prepared.defaultWorkspaceId, srcId, nowIso)
      // Plant an in-flight item that wrote 50 MiB more than its 1 MiB reservation
      db.prepare(
        `insert into inbox_item (workspace_id, id, source_id, locator, filename, size_bytes, sha256, state, reserved_bytes, written_bytes, reserved_at, created_at, updated_at)
         values (?, ?, ?, 'overwritten.pdf', 'overwritten.pdf', 1000, ?, 'ingesting', 1048576, 52428800, ?, ?, ?)`,
      ).run(prepared.defaultWorkspaceId, "up_01ARZ3NDEKTSV4RRFFQ69G5FAV", srcId, "a".repeat(64), nowIso, nowIso, nowIso)
      db.close()

      // Use a valid freeBytes for create/PUT, then drop freeBytes below threshold before complete
      let currentFree = minFree + 10 * 1024 * 1024
      const dynamicDisk: DiskSpace = {
        freeBytes: () => Promise.resolve(currentFree),
        readMountTable: () => Promise.resolve(null),
      }
      const c2 = compose(config, { clock, disk: dynamicDisk })
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: c2, getLocalToken: () => TEST_TOKEN })
      try {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: "second.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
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

        // Now drop free disk below threshold; if reserved - written were NOT floored at 0, -50 MiB would falsely grant +50 MiB free!
        currentFree = minFree - 100 * 1024
        const comp = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id}/complete`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json", "idempotency-key": "resv-floor-zero-00001" }),
            body: JSON.stringify({}),
          }),
        )
        expect(comp.status).toBe(507)
        expect(((await comp.json()) as { code: string }).code).toBe("disk_full")
      } finally {
        await c2.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-24: an injected ENOSPC during render fails the job disk_full (retryable), keeps the previous version live and releases the reservation", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-resv-enospc-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const idGen = createNodeIdGen(clock)
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const nowIso = clock.now().toISOString()
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvPrev = idGen.next("dv")
      const upId = idGen.next("up")
      const prevSha = "1".repeat(64)

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)")
          .run(wsId, srcId, nowIso)
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 100, 'application/pdf', 'blobs/w/k', ?)")
          .run(wsId, prevSha, nowIso)
        db.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'doc.pdf', ?)")
          .run(wsId, docId, srcId, nowIso)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at, published_at) values (?, ?, ?, 1, ?, 100, 'published', ?, ?)")
          .run(wsId, dvPrev, docId, prevSha, nowIso, nowIso)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?")
          .run(dvPrev, wsId, docId)
        db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, size_bytes, sha256, state, document_id, reserved_bytes, written_bytes, reserved_at, created_at, updated_at) values (?, ?, ?, 'doc.pdf', 'doc.pdf', 500, ?, 'ingesting', ?, 200000, 10000, ?, ?, ?)")
          .run(wsId, upId, srcId, "2".repeat(64), docId, nowIso, nowIso, nowIso)
      })

      const pdfFile = path.join(dir, "sample.pdf")
      writeFileSync(pdfFile, generateValidPdf())

      const enospcPdf: PdfProcessor = {
        ...createPopplerPdfProcessor({ sandbox: createPosixSandboxRunner({ mode: "limited" }) }),
        renderPages: () => {
          const err = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
          return Promise.reject(err)
        },
      }

      const ingest = container.services.ingest
      if (!ingest) throw new Error("expected ingest service")
      const registry = createHandlerRegistry()
      registry.register("ingest.render_test", async (ctx, payload: { readonly inboxItemId: Id<"up"> }) => {
        return runRenderStep(
          {
            dataRoot: dir,
            pdf: enospcPdf,
            ingestStore: ingest.store,
            clock,
          },
          {
            workspaceId: ctx.job.workspaceId,
            jobId: ctx.job.id,
            inboxItemId: payload.inboxItemId,
            pdfPath: pdfFile,
            pageCount: 1,
          },
        )
      })

      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "test" }, requestId: "req-enospc" }
      const { job } = await container.jobs.enqueue(scope, {
        type: "ingest.render_test",
        idempotencyKey: `render-${upId}`,
        payloadJson: JSON.stringify({ inboxItemId: upId }),
      })

      const loop = createWorkerJobLoop({
        workerId: "w-enospc",
        queue: container.sqliteJobs ?? container.jobs,
        registry,
        services: container.services,
      })
      await loop.tickOnce()

      const afterJob = store.writer.readOnly(
        (db) => db.prepare("select state, error_json from job where workspace_id = ? and id = ?").get(wsId, job.id) as { state: string; error_json: string },
      )
      expect(afterJob.state).toBe("queued") // retryable -> requeued!
      const errObj = JSON.parse(afterJob.error_json) as { code: string; retryable: boolean }
      expect(errObj.code).toBe("disk_full")
      expect(errObj.retryable).toBe(true)

      const docRow = store.writer.readOnly(
        (db) => db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(wsId, docId) as { published_version_id: string },
      )
      expect(docRow.published_version_id).toBe(dvPrev)

      const inboxRow = store.writer.readOnly(
        (db) => db.prepare("select reserved_bytes, written_bytes from inbox_item where workspace_id = ? and id = ?").get(wsId, upId) as { reserved_bytes: number; written_bytes: number },
      )
      expect(inboxRow.reserved_bytes).toBe(0)
      expect(inboxRow.written_bytes).toBe(0)
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-24: every transition to a terminal inbox state zeroes both columns in its transaction; startup and the sweep zero them for an ingesting item whose job is dead", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-resv-term-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const idGen = createNodeIdGen(clock)
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const nowIso = clock.now().toISOString()
      const srcId = idGen.next("src")
      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)")
          .run(wsId, srcId, nowIso)
      })

      // Test every terminal state transition zeroes reserved_bytes & written_bytes
      for (const terminalState of TERMINAL_INBOX_STATES) {
        const upId = idGen.next("up")
        await store.writer.write((db) => {
          db.prepare(
            `insert into inbox_item (workspace_id, id, source_id, locator, filename, state, reserved_bytes, written_bytes, reserved_at, created_at, updated_at)
             values (?, ?, ?, ?, ?, 'ingesting', 500000, 12345, ?, ?, ?)`,
          ).run(wsId, upId, srcId, `${terminalState}.pdf`, `${terminalState}.pdf`, nowIso, nowIso, nowIso)
        })

        const ingest = container.services.ingest
        if (!ingest) throw new Error("expected ingest service")
        await ingest.store.transitionInboxState({
          workspaceId: wsId,
          inboxItemId: upId,
          nextState: terminalState,
          nowIso,
        })

        const row = store.writer.readOnly(
          (db) => db.prepare("select state, reserved_bytes, written_bytes from inbox_item where workspace_id = ? and id = ?").get(wsId, upId) as { state: string; reserved_bytes: number; written_bytes: number },
        )
        expect(row.state).toBe(terminalState)
        expect(row.reserved_bytes).toBe(0)
        expect(row.written_bytes).toBe(0)
      }

      // Plant an ingesting item whose job is dead -> retention.sweep and startup reclaim both zero it
      const deadUp1 = idGen.next("up")
      const deadUp2 = idGen.next("up")
      const deadJob1 = idGen.next("job")
      const deadJob2 = idGen.next("job")
      await store.writer.write((db) => {
        for (const [upId, jobId] of [[deadUp1, deadJob1], [deadUp2, deadJob2]] as const) {
          db.prepare(
            `insert into inbox_item (workspace_id, id, source_id, locator, filename, state, reserved_bytes, written_bytes, reserved_at, created_at, updated_at)
             values (?, ?, ?, ?, ?, 'ingesting', 900000, 100000, ?, ?, ?)`,
          ).run(wsId, upId, srcId, `${upId}.pdf`, `${upId}.pdf`, nowIso, nowIso, nowIso)
          db.prepare(
            `insert into job (workspace_id, id, type, state, priority, run_after, attempts, max_attempts, idempotency_key, payload_json, created_at, updated_at, finished_at)
             values (?, ?, 'ingest.preflight', 'dead', 0, ?, 5, 5, ?, ?, ?, ?, ?)`,
          ).run(wsId, jobId, nowIso, `dead-${upId}`, JSON.stringify({ inboxItemId: upId }), nowIso, nowIso, nowIso)
        }
      })

      // 1. Retention sweep reclaims dead ingesting reservations
      await container.services.retention.sweep()
      const afterSweep = store.writer.readOnly(
        (db) => db.prepare("select reserved_bytes, written_bytes from inbox_item where workspace_id = ? and id = ?").get(wsId, deadUp1) as { reserved_bytes: number; written_bytes: number },
      )
      expect(afterSweep.reserved_bytes).toBe(0)
      expect(afterSweep.written_bytes).toBe(0)

      // 2. Re-plant deadUp2 reservation and run startup reclaim
      await store.writer.write((db) => {
        db.prepare("update inbox_item set reserved_bytes = 800000, written_bytes = 50000 where workspace_id = ? and id = ?")
          .run(wsId, deadUp2)
      })
      const ingest = container.services.ingest
      if (!ingest) throw new Error("expected ingest service")
      const reclaimed = await ingest.reclaimDeadReservations()
      expect(reclaimed).toBeGreaterThanOrEqual(1)
      const afterStartup = store.writer.readOnly(
        (db) => db.prepare("select reserved_bytes, written_bytes from inbox_item where workspace_id = ? and id = ?").get(wsId, deadUp2) as { reserved_bytes: number; written_bytes: number },
      )
      expect(afterStartup.reserved_bytes).toBe(0)
      expect(afterStartup.written_bytes).toBe(0)
    } finally {
      await container.close()
      store.close()
    }
  })
})
