import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import sharp from "sharp"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { startBuiltServer, type BuiltServerHandle } from "../../helpers/built-server"

let srv: BuiltServerHandle
let dataRoot: string
let assetId: string
let pdfAssetId: string
let itemId: string
let imgSha: string

function listBlobs(root: string): string[] {
  const blobsDir = path.join(root, "blobs")
  if (!existsSync(blobsDir)) return []
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(path.relative(blobsDir, p))
    }
  }
  walk(blobsDir)
  return out.toSorted()
}

describe("api-e2e/assets/build", () => {
  beforeAll(async () => {
    dataRoot = mkdtempSync(path.join(os.tmpdir(), "exhibit-e2e-assets-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dataRoot, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dataRoot, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot, writer: store.writer, clock, role: "worker" })

    const wsId = prepared.defaultWorkspaceId
    const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
    const imgBytes = new Uint8Array(
      await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 40, g: 50, b: 60 } } })
        .png()
        .toBuffer(),
    )
    imgSha = createHash("sha256").update(imgBytes).digest("hex")
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ\n%%EOF\n")
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

    const lease = await leases.acquire("blobs", "seed:1", 60_000)
    if (!lease) throw new Error("expected blobs lease")
    await blobs.put(scope, lease, imgBytes, { mime: "image/png", maxBytes: 10 * 1024 * 1024 })
    await blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 10 * 1024 * 1024 })

    const srcId = idGen.next("src")
    const docId = idGen.next("doc")
    const dvId = idGen.next("dv")
    itemId = idGen.next("itm")
    const itvId = idGen.next("itv")
    assetId = idGen.next("ast")
    pdfAssetId = idGen.next("ast")

    await store.writer.write((db) => {
      const now = clock.now().toISOString()
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'e2e.pdf', 'Line\r\nBreak Title', ?)").run(wsId, docId, srcId, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
      db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dvId, imgSha)
      db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, now)
      db.prepare(
        `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, status, created_at)
         values (?, ?, ?, ?, 1, 1, 'chart', 'Built Crop', 1, 'sum', ?, 'built crop', 'stage1', 'live', ?)`,
      ).run(wsId, itvId, itemId, dvId, imgSha, now)
      db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 1200, 800, 150, ?)").run(wsId, assetId, dvId, imgSha, now)
      db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, created_at) values (?, ?, ?, 'pdf', ?, 'application/pdf', ?)").run(wsId, pdfAssetId, dvId, pdfSha, now)
    })
    await leases.release("blobs", "seed:1", lease.epoch)
    store.close()

    srv = await startBuiltServer({ appDir: process.cwd(), dataRoot })
  }, 60_000)

  afterAll(async () => {
    await srv.stop()
    if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
  })

  it("AC-53: on the built server /pages/* is 404 and the build holds no evidence files under public/", async () => {
    const res = await fetch(`${srv.url}/pages/sample.jpg`, {
      headers: { authorization: `Bearer ${srv.token}` },
    })
    expect(res.status).toBe(404)
    const publicDir = path.join(process.cwd(), "public")
    if (existsSync(publicDir)) {
      const files = readdirSync(publicDir, { recursive: true }).map(String)
      expect(files.filter((f) => /\.(pdf|png|jpe?g|webp)$/i.test(f) || f.startsWith("pages"))).toEqual([])
    }
  })

  it("AC-53: responses carry Cache-Control: private, ETag = sha256, nosniff, a CR/LF-free disposition and width/height/dpi; PDF Range is 206", async () => {
    const res = await fetch(`${srv.url}/v1/assets/${assetId}`, {
      headers: { authorization: `Bearer ${srv.token}` },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toContain("private")
    expect(res.headers.get("etag")).toBe(`"${imgSha}"`)
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
    const disp = res.headers.get("content-disposition") ?? ""
    expect(disp.length).toBeGreaterThan(0)
    expect(/[\r\n]/.test(disp)).toBe(false)
    expect(res.headers.get("x-asset-width")).toBe("1200")
    expect(res.headers.get("x-asset-height")).toBe("800")
    expect(res.headers.get("x-asset-dpi")).toBe("150")

    const rangeRes = await fetch(`${srv.url}/v1/assets/${pdfAssetId}`, {
      headers: { authorization: `Bearer ${srv.token}`, range: "bytes=0-7" },
    })
    expect(rangeRes.status).toBe(206)
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes")
    expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-7\//)
    expect(await rangeRes.text()).toBe("%PDF-1.4")
  })

  it("AC-53: fuzzed ../, absolute, encoded and NUL inputs never read outside CS_DATA_ROOT", async () => {
    const fuzzIds = [
      "../../etc/passwd",
      "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "/etc/passwd",
      "ast_%00etc",
      "..\\..\\package.json",
    ]
    for (const bad of fuzzIds) {
      const res = await fetch(`${srv.url}/v1/assets/${encodeURIComponent(bad)}`, {
        headers: { authorization: `Bearer ${srv.token}` },
      })
      expect([400, 404]).toContain(res.status)
    }
  })

  it("AC-144: a GET for an unseen width writes no catalog row and no blob", async () => {
    const dbBefore = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
    const assetCountBefore = (dbBefore.prepare("select count(*) as c from asset").get() as { c: number }).c
    const blobCountBefore = (dbBefore.prepare("select count(*) as c from blob").get() as { c: number }).c
    dbBefore.close()
    const filesBefore = listBlobs(dataRoot)

    const res = await fetch(`${srv.url}/v1/items/${itemId}/crop?w=480`, {
      headers: { authorization: `Bearer ${srv.token}` },
    })
    expect(res.status).toBe(200)
    const buf = Buffer.from(await res.arrayBuffer())
    const meta = await sharp(buf).metadata()
    expect(meta.width).toBe(480)

    const dbAfter = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
    const assetCountAfter = (dbAfter.prepare("select count(*) as c from asset").get() as { c: number }).c
    const blobCountAfter = (dbAfter.prepare("select count(*) as c from blob").get() as { c: number }).c
    dbAfter.close()
    const filesAfter = listBlobs(dataRoot)

    expect(assetCountAfter).toBe(assetCountBefore)
    expect(blobCountAfter).toBe(blobCountBefore)
    expect(filesAfter).toEqual(filesBefore)
  })
})
