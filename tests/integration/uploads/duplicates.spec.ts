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

describe("uploads/duplicates", () => {
  it("AC-26: same bytes for the same document is duplicate with no version; at another locator duplicate with duplicate_of_document_id", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-dup-same-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const webContainer = compose(config, { clock, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: webContainer, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf({ pages: 1, text: "Annual report 2026" })
      const uploadAndComplete = async (filename: string, idem: string) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename, bytes: pdf.byteLength, sha256: sha256(pdf) }),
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
            headers: authHeaders({ "content-type": "application/json", "idempotency-key": idem }),
            body: JSON.stringify({}),
          }),
        )
        return { id, comp }
      }

      const first = await uploadAndComplete("annual.pdf", "dup-first-0000001")
      expect(first.comp.status).toBe(202)

      // Process preflight job so document & version exist
      const worker = compose(config, { clock, role: "worker" })
      try {
        const reg = createHandlerRegistry()
        registerMaintenanceHandlers(reg)
        const loop = createWorkerJobLoop({
          workerId: "w-dup",
          queue: worker.sqliteJobs ?? worker.jobs,
          registry: reg,
          services: worker.services,
        })
        await loop.tickOnce()
      } finally {
        await worker.close()
      }

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const doc = db.prepare("select id from document").get() as { id: string }
      db.close()

      // Same bytes, same locator -> duplicate, no second version
      const sameDoc = await uploadAndComplete("annual.pdf", "dup-same-doc-0001")
      expect(sameDoc.comp.status).toBe(409)
      const sameBody = (await sameDoc.comp.json()) as { code: string; duplicateOfDocumentId?: string }
      expect(sameBody.code).toBe("duplicate")
      expect(sameBody.duplicateOfDocumentId).toBe(doc.id)

      // Same bytes, different locator -> duplicate with duplicate_of_document_id set in inbox_item
      const otherLoc = await uploadAndComplete("renamed-annual.pdf", "dup-other-loc-001")
      expect(otherLoc.comp.status).toBe(409)
      const otherBody = (await otherLoc.comp.json()) as { code: string; duplicateOfDocumentId?: string }
      expect(otherBody.code).toBe("duplicate")
      expect(otherBody.duplicateOfDocumentId).toBe(doc.id)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect((db2.prepare("select count(*) as c from document_version").get() as { c: number }).c).toBe(1)
        const otherInbox = db2
          .prepare("select state, duplicate_of_document_id, reserved_bytes, written_bytes from inbox_item where id = ?")
          .get(otherLoc.id) as { state: string; duplicate_of_document_id: string | null; reserved_bytes: number; written_bytes: number }
        expect(otherInbox.state).toBe("duplicate")
        expect(otherInbox.duplicate_of_document_id).toBe(doc.id)
        expect(otherInbox.reserved_bytes).toBe(0)
        expect(otherInbox.written_bytes).toBe(0)
      } finally {
        db2.close()
      }
    } finally {
      await webContainer.close()
    }
  })

  it("AC-26: same bytes in another workspace ingest fully with duplicate: false and no field or timing branch referencing the other workspace", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-dup-ws-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const idGen = createNodeIdGen(clock)
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const wsB = await store.createWorkspace({ slug: "ws-b", name: "Workspace B", ownerId: prepared.localUserId })
    store.close()
    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const pdf = generateValidPdf({ pages: 1, text: "Cross-workspace isolation" })
      const pdfHash = sha256(pdf)
      const ingest = container.services.ingest
      if (!ingest) throw new Error("expected ingest service")
      const dupLookupSpy = vi.spyOn(ingest.store, "findDuplicateBySha256")

      const runForWorkspace = async (workspaceId: typeof prepared.defaultWorkspaceId, name: string) => {
        const principal = {
          kind: "user" as const,
          userId: prepared.localUserId,
          workspaceId,
          role: "owner" as const,
          via: "local" as const,
        }
        const created = await ingest.createUpload(
          principal,
          { filename: name, bytes: pdf.byteLength, sha256: pdfHash },
          { requestId: `req-cr-${workspaceId}` },
        )
        await ingest.uploadContent(
          principal,
          {
            inboxItemId: created.id,
            stream: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(pdf)
                c.close()
              },
            }),
          },
          { requestId: `req-put-${workspaceId}` },
        )
        return ingest.completeUpload(
          principal,
          { inboxItemId: created.id, autoStart: true },
          { requestId: `req-comp-${workspaceId}` },
        )
      }

      const resA = await runForWorkspace(prepared.defaultWorkspaceId, "report.pdf")
      // Process workspace A preflight job
      const reg = createHandlerRegistry()
      registerMaintenanceHandlers(reg)
      const loop = createWorkerJobLoop({
        workerId: "w-ws",
        queue: container.sqliteJobs ?? container.jobs,
        registry: reg,
        services: container.services,
      })
      await loop.tickOnce()

      const resB = await runForWorkspace(wsB, "report.pdf")
      await loop.tickOnce()

      expect(resA.duplicate).toBe(false)
      expect(resB.duplicate).toBe(false)
      expect(Object.keys(resA).toSorted()).toEqual(Object.keys(resB).toSorted())
      expect(JSON.stringify(resB)).not.toContain(prepared.defaultWorkspaceId)

      // Every duplicate lookup was strictly scoped to the caller's workspace
      expect(dupLookupSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(dupLookupSpy.mock.calls[0][0].workspaceId).toBe(prepared.defaultWorkspaceId)
      expect(dupLookupSpy.mock.calls[1][0].workspaceId).toBe(wsB)

      const dbCheck = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const versionsCount = (dbCheck.prepare("select count(*) as c from document_version").get() as { c: number }).c
      dbCheck.close()
      expect(versionsCount).toBe(2)
    } finally {
      await container.close()
    }
  })

  it("AC-26: two concurrent identical uploads give one version", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-dup-race-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const c1 = compose(config, { clock, role: "web" })
    const c2 = compose(config, { clock, role: "web" })
    const d1 = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: c1, getLocalToken: () => TEST_TOKEN })
    const d2 = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: c2, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf({ pages: 1, text: "Concurrent duplicate" })
      const stage = async (dispatch: (r: Request) => Promise<Response>) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: "same.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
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
        return id
      }

      const [id1, id2] = await Promise.all([stage(d1), stage(d2)])
      const [r1, r2] = await Promise.all([
        d1(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id1}/complete`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json", "idempotency-key": "dup-race-1-000001" }),
            body: JSON.stringify({}),
          }),
        ),
        d2(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id2}/complete`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json", "idempotency-key": "dup-race-2-000001" }),
            body: JSON.stringify({}),
          }),
        ),
      ])

      const statuses = [r1.status, r2.status].toSorted((a, b) => a - b)
      expect(statuses).toEqual([202, 409])

      const worker = compose(config, { clock, role: "worker" })
      try {
        const reg = createHandlerRegistry()
        registerMaintenanceHandlers(reg)
        const loop = createWorkerJobLoop({
          workerId: "w-race",
          queue: worker.sqliteJobs ?? worker.jobs,
          registry: reg,
          services: worker.services,
        })
        await loop.tickOnce()
        await loop.tickOnce()
      } finally {
        await worker.close()
      }

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect((db.prepare("select count(*) as c from document_version").get() as { c: number }).c).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      await c1.close()
      await c2.close()
    }
  })
})
