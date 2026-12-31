import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Id } from "../../../core/domain/ids"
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

describe("uploads/complete-tx", () => {
  it("AC-25: complete writes the inbox row and enqueues ingest.preflight in one unit of work, so both exist or neither does", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-tx-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const idGen = createNodeIdGen(clock)
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "web" })
    const container = compose(config, { clock, idGen, catalog: store, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf = generateValidPdf({ pages: 1, text: "Atomic tx" })
      const cr = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "tx.pdf", bytes: pdf.byteLength, sha256: sha256(pdf) }),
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

      // Inject failure AFTER enqueue inside the complete unit of work
      const principal = await container.localPrincipal.getLocalPrincipal()
      const ingest = container.services.ingest
      if (!ingest) throw new Error("expected ingest service")
      await expect(
        ingest.completeUpload(
          principal,
          { inboxItemId: id as Id<"up">, autoStart: true },
          {
            requestId: "req-tx-fail",
            afterEnqueueInTx: () => {
              throw new Error("injected failure after enqueue")
            },
          },
        ),
      ).rejects.toThrow("injected failure after enqueue")

      // Both the inbox state transition (to queued) AND the ingest.preflight job must be rolled back!
      const inboxRow = store.writer.readOnly(
        (db) => db.prepare("select state, reserved_bytes from inbox_item where id = ?").get(id) as { state: string; reserved_bytes: number },
      )
      expect(inboxRow.state).toBe("hashing")
      expect(inboxRow.reserved_bytes).toBe(0)

      const jobCount = store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from job where type = 'ingest.preflight'").get() as { c: number }).c,
      )
      expect(jobCount).toBe(0)
    } finally {
      await container.close()
      store.close()
    }
  })

  it("AC-25: preflight deletes inbox/<up_id> after its blob put commits, and upload.gc removes inbox files with no live inbox row", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-comp-orphan-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const webContainer = compose(config, { clock, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: webContainer, getLocalToken: () => TEST_TOKEN })

    try {
      const pdf1 = generateValidPdf({ pages: 1, text: "Run preflight" })
      const pdf2 = generateValidPdf({ pages: 1, text: "Awaiting preflight" })

      const stage = async (name: string, bytes: Uint8Array, idem: string) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: name, bytes: bytes.byteLength, sha256: sha256(bytes) }),
          }),
        )
        const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
        await dispatch(
          new Request(`http://127.0.0.1:3000${uploadUrl}`, {
            method: "PUT",
            headers: authHeaders({ "content-type": "application/pdf" }),
            body: Buffer.from(bytes),
          }),
        )
        const comp = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/uploads/${id}/complete`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json", "idempotency-key": idem }),
            body: JSON.stringify({}),
          }),
        )
        expect(comp.status).toBe(202)
        return id
      }

      const idDone = await stage("done.pdf", pdf1, "orphan-done-000001")
      const idWaiting = await stage("waiting.pdf", pdf2, "orphan-wait-000001")

      // Plant an orphan inbox file with no inbox_item row
      const orphanPath = path.join(dir, "inbox", "up_orphan_x")
      mkdirSync(path.dirname(orphanPath), { recursive: true })
      writeFileSync(orphanPath, "orphan-bytes", "utf8")

      // Run upload.gc BEFORE preflight: orphan is removed, waiting live inbox files STAY!
      const workerContainer = compose(config, { clock, role: "worker" })
      try {
        const workerIngest = workerContainer.services.ingest
        if (!workerIngest) throw new Error("expected worker ingest service")
        const gc = await workerIngest.runUploadGc()
        expect(gc.removedOrphans).toContain("up_orphan_x")
        expect(existsSync(orphanPath)).toBe(false)
        expect(existsSync(path.join(dir, "inbox", idDone))).toBe(true)
        expect(existsSync(path.join(dir, "inbox", idWaiting))).toBe(true)

        // Now run preflight jobs via worker loop -> after blob put commits, inbox/<up_id> files are deleted!
        const reg = createHandlerRegistry()
        registerMaintenanceHandlers(reg)
        const loop = createWorkerJobLoop({
          workerId: "w-orphan",
          queue: workerContainer.sqliteJobs ?? workerContainer.jobs,
          registry: reg,
          services: workerContainer.services,
        })
        await loop.tickOnce()
        await loop.tickOnce()

        expect(existsSync(path.join(dir, "inbox", idDone))).toBe(false)
        expect(existsSync(path.join(dir, "inbox", idWaiting))).toBe(false)

        const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
        try {
          expect((db.prepare("select count(*) as c from blob").get() as { c: number }).c).toBe(2)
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
})
