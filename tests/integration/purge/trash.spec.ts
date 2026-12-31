import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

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

const TEST_TOKEN = "e".repeat(64)

async function seedPublishedDoc(dir: string, clock: { now(): Date }) {
  const prepared = await prepareDataRoot(dir, { clock })
  const config = loadConfig({ CS_DATA_ROOT: dir }).config
  const container = compose(config, { clock, role: "worker" })
  const wsId = prepared.defaultWorkspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
  const pdfBytes = new TextEncoder().encode("%PDF-1.4 trash-test-doc")
  const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
  const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const imgSha = createHash("sha256").update(imgBytes).digest("hex")

  const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
  await container.blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
  await container.blobs.put(scope, must(lease), imgBytes, { mime: "image/png", maxBytes: 1024 * 1024 })

  const srcId = container.idGen.next("src")
  const docId = container.idGen.next("doc")
  const dvId = container.idGen.next("dv")
  const itmId = container.idGen.next("itm")
  const itvId = container.idGen.next("itv")
  const astId = container.idGen.next("ast")

  const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
  await writer.write((db) => {
    const now = clock.now().toISOString()
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'trash-me.pdf', 'Trashable Revenue Report', ?)").run(wsId, docId, srcId, now)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dvId, imgSha)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
    db.prepare(
      `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, status, created_at)
       values (?, ?, ?, ?, 1, 1, 'chart', 'Trashable Chart UniqueToken', 1, 'sum', ?, 'Trashable Chart UniqueToken', 'stage1', 'live', ?)`,
    ).run(wsId, itvId, itmId, dvId, imgSha, now)
    db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 100, 100, 72, ?)").run(wsId, astId, dvId, imgSha, now)
  })
  await container.leases.release("blobs", "seed:1", must(lease).epoch)
  await must(container.services.index).indexKeywordForVersion(scope, dvId, { vectorPending: false })

  return { container, wsId, docId, dvId, itmId, itvId, astId, pdfSha }
}

describe("purge/trash", () => {
  it("AC-36: DELETE returns 202 and moves the document to the trash: search, item, asset, page and crop requests are 404 and its index docs are gone", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-trash-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const { container, docId, dvId, itmId, astId } = await seedPublishedDoc(dir, clock)
    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const delRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}`, { method: "DELETE", headers: hdrs }))
      expect(delRes.status).toBe(202)

      // Search returns no hits
      const searchRes = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=UniqueToken&mode=keyword", { headers: hdrs }))
      const searchBody = (await searchRes.json()) as { data: unknown[] }
      expect(searchBody.data).toEqual([])

      // Index docs are gone
      const idxIds = await container.searchIndex.listDocIds()
      expect(idxIds.ids).toEqual([])

      // Item, source, asset, crop, pdf -> 404
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}`, { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/source`, { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/crop`, { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/assets/${astId}`, { headers: hdrs }))).status).toBe(404)
      expect((await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}/versions/${dvId}/pdf`, { headers: hdrs }))).status).toBe(404)
    } finally {
      await container.close()
    }
  })

  it("AC-36: restore within CS_TRASH_DAYS brings back the same ids and search results", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-trash-2-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const { container, wsId, docId, dvId, itmId, itvId } = await seedPublishedDoc(dir, clock)
    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const delRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}`, { method: "DELETE", headers: hdrs }))
      expect(delRes.status).toBe(202)

      // Advance 10 days (within 30-day window) and restore
      nowMs += 10 * 86_400_000
      const restoreRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}:restore`, { method: "POST", headers: hdrs }))
      expect(restoreRes.status).toBe(200)

      // Drain index.keyword job enqueued by restore
      const scope = { workspaceId: wsId, actor: { kind: "system" as const, component: "worker" }, requestId: "restore-idx" }
      await must(container.services.index).indexKeywordForVersion(scope, dvId, { vectorPending: false })

      const itemRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}`, { headers: hdrs }))
      expect(itemRes.status).toBe(200)
      const itemBody = (await itemRes.json()) as { itemId: string; itemVersionId: string }
      expect(itemBody.itemId).toBe(itmId)
      expect(itemBody.itemVersionId).toBe(itvId)

      const searchRes = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=UniqueToken&mode=keyword", { headers: hdrs }))
      const searchBody = (await searchRes.json()) as { data: { itemId: string }[] }
      expect(searchBody.data.map((h) => h.itemId)).toEqual([itmId])
    } finally {
      await container.close()
    }
  })

  it("AC-36: when the window ends, or on ?purge=true, deletion.purge runs and a tombstone with locator and sha256 exists", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-trash-3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const { container, wsId, docId, pdfSha } = await seedPublishedDoc(dir, clock)
    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const delRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docId}?purge=true`, { method: "DELETE", headers: hdrs }))
      expect(delRes.status).toBe(202)

      // Execute the queued deletion.purge job
      const job = await container.jobs.claim("w1", ["deletion.purge"], 60_000)
      expect(job).not.toBeNull()
      await must(container.services.deletion).purgeDocument({
        workspaceId: wsId,
        documentId: docId,
        ownerId: `${must(job).id}:1`,
        deletedBy: (await container.localPrincipal.getLocalPrincipal()).userId,
      })

      const writer = (container.catalog as unknown as { readonly writer: { readOnly: <T>(fn: (db: { prepare: (s: string) => { get: (...a: unknown[]) => unknown } }) => T) => T } }).writer
      const tmb = writer.readOnly((db) =>
        db.prepare("select entity_id, locator, sha256 from tombstone where workspace_id = ? and entity_id = ?").get(wsId, docId),
      ) as { entity_id: string; locator: string; sha256: string } | undefined
      expect(tmb).toEqual({ entity_id: docId, locator: "trash-me.pdf", sha256: pdfSha })
    } finally {
      await container.close()
    }
  })
})
