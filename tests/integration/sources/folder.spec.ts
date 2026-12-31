import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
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

async function drainWorker(dataRoot: string, clock: { now: () => Date }): Promise<void> {
  const config = loadConfig({ CS_DATA_ROOT: dataRoot }).config
  const worker = compose(config, { clock, role: "worker" })
  try {
    const reg = createHandlerRegistry()
    registerMaintenanceHandlers(reg)
    const loop = createWorkerJobLoop({
      workerId: "w-folder",
      queue: worker.sqliteJobs ?? worker.jobs,
      registry: reg,
      services: worker.services,
    })
    for (let i = 0; i < 10; i += 1) {
      const ran = await loop.tickOnce()
      if (!ran) break
    }
  } finally {
    await worker.close()
  }
}

describe("sources/folder", () => {
  it("AC-27: issuer-a/results.pdf and issuer-b/results.pdf are two documents and ingesting the second leaves the first unchanged", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-src-two-"))
    const watched = mkdtempSync(path.join(os.tmpdir(), "exhibit-watched-two-"))
    dirs.push(dir, watched)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const web = compose(config, { clock, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: web, getLocalToken: () => TEST_TOKEN })

    try {
      mkdirSync(path.join(watched, "issuer-a"), { recursive: true })
      mkdirSync(path.join(watched, "issuer-b"), { recursive: true })
      writeFileSync(path.join(watched, "issuer-a", "results.pdf"), generateValidPdf({ pages: 1, text: "Issuer A Results" }))

      const createSrc = await dispatch(
        new Request("http://127.0.0.1:3000/v1/sources", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ kind: "local_folder", name: "Watched", rootPath: watched }),
        }),
      )
      expect(createSrc.status).toBe(201)
      const source = (await createSrc.json()) as { id: string }

      // Sync #1 -> ingests issuer-a/results.pdf
      const sync1 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-sync-1-000001" }),
          body: JSON.stringify({}),
        }),
      )
      expect(sync1.status).toBe(202)
      await drainWorker(dir, clock)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const docA = db1.prepare("select id, locator from document where locator = 'issuer-a/results.pdf'").get() as { id: string; locator: string }
      const verA = db1.prepare("select id, pdf_sha256 from document_version where document_id = ?").get(docA.id) as { id: string; pdf_sha256: string }
      db1.close()
      expect(docA).toBeDefined()

      // Add issuer-b/results.pdf and sync #2
      writeFileSync(path.join(watched, "issuer-b", "results.pdf"), generateValidPdf({ pages: 2, text: "Issuer B Results" }))
      const sync2 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-sync-2-000001" }),
          body: JSON.stringify({}),
        }),
      )
      expect(sync2.status).toBe(202)
      await drainWorker(dir, clock)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const docs = db2.prepare("select id, locator from document order by locator asc").all() as { id: string; locator: string }[]
        expect(docs.map((d) => d.locator)).toEqual(["issuer-a/results.pdf", "issuer-b/results.pdf"])
        expect(docs[0].id).toBe(docA.id)
        expect(docs[1].id).not.toBe(docA.id)

        const versA = db2.prepare("select id, pdf_sha256 from document_version where document_id = ?").all(docA.id) as { id: string; pdf_sha256: string }[]
        expect(versA).toEqual([verA])
      } finally {
        db2.close()
      }
    } finally {
      await web.close()
    }
  })

  it("AC-27: moving a file between watched sub-folders updates the locator (audited) and creates no document or version; R45 ties record no move", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-src-move-"))
    const watched = mkdtempSync(path.join(os.tmpdir(), "exhibit-watched-move-"))
    dirs.push(dir, watched)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const web = compose(config, { clock, role: "web" })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: web, getLocalToken: () => TEST_TOKEN })

    try {
      mkdirSync(path.join(watched, "inbox-a"), { recursive: true })
      mkdirSync(path.join(watched, "archive-b"), { recursive: true })
      const pdfMovable = generateValidPdf({ pages: 1, text: "Movable file" })
      writeFileSync(path.join(watched, "inbox-a", "move.pdf"), pdfMovable)

      const createSrc = await dispatch(
        new Request("http://127.0.0.1:3000/v1/sources", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ kind: "local_folder", name: "MoveWatch", rootPath: watched }),
        }),
      )
      const source = (await createSrc.json()) as { id: string }

      // Initial sync
      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-move-sync-1-001" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorker(dir, clock)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const origDoc = db1.prepare("select id, locator from document").get() as { id: string; locator: string }
      const origVerCount = (db1.prepare("select count(*) as c from document_version").get() as { c: number }).c
      db1.close()
      expect(origDoc.locator).toBe("inbox-a/move.pdf")
      expect(origVerCount).toBe(1)

      // 1. Clean 1-to-1 move: inbox-a/move.pdf -> archive-b/move.pdf
      renameSync(path.join(watched, "inbox-a", "move.pdf"), path.join(watched, "archive-b", "move.pdf"))
      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-move-sync-2-001" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorker(dir, clock)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const afterMoveDocs = db2.prepare("select id, locator from document").all() as { id: string; locator: string }[]
      const afterMoveVerCount = (db2.prepare("select count(*) as c from document_version").get() as { c: number }).c
      const moveAudits = db2.prepare("select action, target_id from audit_event where action = 'document.move'").all() as { action: string; target_id: string }[]
      db2.close()

      expect(afterMoveDocs).toEqual([{ id: origDoc.id, locator: "archive-b/move.pdf" }])
      expect(afterMoveVerCount).toBe(1)
      expect(moveAudits).toHaveLength(1)
      expect(moveAudits[0].target_id).toBe(origDoc.id)

      // 2. R45 tie case A: 1 disappeared + 2 new with same sha256 -> NO move recorded!
      rmSync(path.join(watched, "archive-b", "move.pdf"))
      writeFileSync(path.join(watched, "inbox-a", "copy1.pdf"), pdfMovable)
      writeFileSync(path.join(watched, "inbox-a", "copy2.pdf"), pdfMovable)
      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-move-sync-3-001" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorker(dir, clock)

      const db3 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const tieAAudits = db3.prepare("select count(*) as c from audit_event where action = 'document.move'").get() as { c: number }
      const tieADoc = db3.prepare("select locator from document where id = ?").get(origDoc.id) as { locator: string }
      db3.close()
      expect(tieAAudits.c).toBe(1) // unchanged! no move recorded for 1->2 tie
      expect(tieADoc.locator).toBe("archive-b/move.pdf")

      // 3. R45 tie case B: 2 disappeared + 1 new with same sha256 -> NO move recorded!
      // Seed two distinct docs with the same sha256 in the DB, both disappeared on disk, and 1 new file with that sha256
      const tieShaPdf = generateValidPdf({ pages: 1, text: "Tie B payload" })
      const db4w = new BetterSqlite3(path.join(dir, "catalog.db"))
      const wsId = (db4w.prepare("select workspace_id from document limit 1").get() as { workspace_id: string }).workspace_id
      const nowIso = clock.now().toISOString()
      const tieSha = (await import("node:crypto")).createHash("sha256").update(tieShaPdf).digest("hex")
      db4w.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, ?, 'application/pdf', 'blobs/w/tie', ?)").run(wsId, tieSha, tieShaPdf.byteLength, nowIso)
      db4w.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA1', ?, 'gone1.pdf', ?)").run(wsId, source.id, nowIso)
      db4w.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA2', ?, 'gone2.pdf', ?)").run(wsId, source.id, nowIso)
      db4w.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, 'dv_01ARZ3NDEKTSV4RRFFQ69G5FA1', 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA1', 1, ?, ?, 'published', ?)").run(wsId, tieSha, tieShaPdf.byteLength, nowIso)
      db4w.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, 'dv_01ARZ3NDEKTSV4RRFFQ69G5FA2', 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA2', 1, ?, ?, 'published', ?)").run(wsId, tieSha, tieShaPdf.byteLength, nowIso)
      db4w.close()

      writeFileSync(path.join(watched, "archive-b", "single-new.pdf"), tieShaPdf)
      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/sources/${source.id}/sync`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json", "idempotency-key": "src-move-sync-4-001" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorker(dir, clock)

      const db5 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const tieBAudits = db5.prepare("select count(*) as c from audit_event where action = 'document.move'").get() as { c: number }
        const gone1 = db5.prepare("select locator from document where id = 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA1'").get() as { locator: string }
        const gone2 = db5.prepare("select locator from document where id = 'doc_01ARZ3NDEKTSV4RRFFQ69G5FA2'").get() as { locator: string }
        expect(tieBAudits.c).toBe(1) // still 1! no move recorded for 2->1 tie
        expect(gone1.locator).toBe("gone1.pdf")
        expect(gone2.locator).toBe("gone2.pdf")
      } finally {
        db5.close()
      }
    } finally {
      await web.close()
    }
  })
})
