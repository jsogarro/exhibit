import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "b".repeat(64)
const NOW = "2027-01-01T12:00:00.000Z"

function authReq(urlPath: string, opts: { readonly method?: string; readonly headers?: Record<string, string> } = {}): Request {
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: opts.method ?? "GET",
    headers: {
      host: "127.0.0.1:3000",
      authorization: `Bearer ${TEST_TOKEN}`,
      ...(opts.method === "DELETE" ? { "idempotency-key": crypto.randomUUID() } : {}),
      ...opts.headers,
    },
  })
}

async function seedRevocableAssetFixture(dir: string) {
  const clock = { now: () => new Date(NOW) }
  const idGen = createNodeIdGen(clock)
  const prepared = await prepareDataRoot(dir, { clock })
  const { config } = loadConfig({ CS_DATA_ROOT: dir })
  const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
  const container = compose(config, { clock, idGen, catalog: store, role: "worker" })

  const wsId = prepared.defaultWorkspaceId
  const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "revocable-seed" }
  const cropBytes = new Uint8Array(
    await sharp({ create: { width: 48, height: 32, channels: 4, background: { r: 32, g: 96, b: 160, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
  const pageBytes = new Uint8Array(
    await sharp({ create: { width: 64, height: 84, channels: 4, background: { r: 240, g: 240, b: 235, alpha: 1 } } })
      .png()
      .toBuffer(),
  )
  const pdfBytes = new TextEncoder().encode("%PDF-1.4\n%revocable-protected-pdf-content-0123456789\n%%EOF\n")

  const lease = await container.leases.acquire("blobs", "revocable:1", 60_000)
  if (!lease) throw new Error("Expected blobs lease")
  const pdfRef = await container.blobs.put(scope, lease, pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
  const cropRef = await container.blobs.put(scope, lease, cropBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
  const pageRef = await container.blobs.put(scope, lease, pageBytes, { mime: "image/png", maxBytes: 1024 * 1024 })
  await container.leases.release("blobs", "revocable:1", lease.epoch)

  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const itemId = idGen.next("itm")
  const itvId = idGen.next("itv")
  const pageAssetId = idGen.next("ast")

  await store.writer.write((db) => {
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Revocable', '{}', ?)").run(wsId, srcId, NOW)
    db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'revocable.pdf', 'Revocable Report', ?)").run(wsId, docId, srcId, NOW)
    db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', 1, ?, ?)").run(wsId, dvId, docId, pdfRef.sha256, pdfBytes.byteLength, NOW, NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, rotation, has_text, status) values (?, ?, 1, 612, 792, 0, 1, 'ok')").run(wsId, dvId)
    db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 64, 84, 120, ?)").run(wsId, pageAssetId, dvId, pageRef.sha256, NOW)
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, NOW)
    db.prepare(
      `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, extraction_status, provenance_badge, acl_scope, status, created_at)
       values (?, ?, ?, ?, 1, 0, 'chart', 'Protected Chart', 1, 'Chart summary', ?, 'protected chart', 'vlm', 'figures_only', 'unresolved', 'workspace', 'live', ?)`,
    ).run(wsId, itvId, itemId, dvId, cropRef.sha256, NOW)
  })

  const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
  return {
    container,
    store,
    dispatch,
    docId,
    dvId,
    itemId,
    itvId,
    pageAssetId,
    cropBytes,
    pageBytes,
    pdfBytes,
    cropSha: cropRef.sha256,
    pageSha: pageRef.sha256,
    pdfSha: pdfRef.sha256,
  }
}

describe("revocable protected assets Cache-Control", () => {
  it("serves private, no-store while preserving ETag, exact bytes, and PDF 206 ranges, then denies immediately on trash", async (ctx) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-revocable-asset-"))
    ctx.onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
    const f = await seedRevocableAssetFixture(dir)
    ctx.onTestFinished(async () => {
      await f.container.close()
      f.store.close()
    })

    const cropUrl = `/v1/items/${f.itemId}/crop?version=${f.itvId}`
    const assetUrl = `/v1/assets/${f.pageAssetId}`
    const pdfUrl = `/v1/documents/${f.docId}/versions/${f.dvId}/pdf`

    const cropRes = await f.dispatch(authReq(cropUrl))
    expect(cropRes.status).toBe(200)
    expect(cropRes.headers.get("cache-control")).toBe("private, no-store")
    expect(cropRes.headers.get("etag")).toBe(`"${f.cropSha}"`)
    expect(cropRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(Buffer.from(await cropRes.arrayBuffer())).toEqual(Buffer.from(f.cropBytes))

    const assetRes = await f.dispatch(authReq(assetUrl))
    expect(assetRes.status).toBe(200)
    expect(assetRes.headers.get("cache-control")).toBe("private, no-store")
    expect(assetRes.headers.get("etag")).toBe(`"${f.pageSha}"`)
    expect(Buffer.from(await assetRes.arrayBuffer())).toEqual(Buffer.from(f.pageBytes))

    const pdfFullRes = await f.dispatch(authReq(pdfUrl))
    expect(pdfFullRes.status).toBe(200)
    expect(pdfFullRes.headers.get("cache-control")).toBe("private, no-store")
    expect(pdfFullRes.headers.get("etag")).toBe(`"${f.pdfSha}"`)
    expect(pdfFullRes.headers.get("accept-ranges")).toBe("bytes")
    expect(Buffer.from(await pdfFullRes.arrayBuffer())).toEqual(Buffer.from(f.pdfBytes))

    const pdfRangeRes = await f.dispatch(authReq(pdfUrl, { headers: { range: "bytes=0-15" } }))
    expect(pdfRangeRes.status).toBe(206)
    expect(pdfRangeRes.headers.get("cache-control")).toBe("private, no-store")
    expect(pdfRangeRes.headers.get("etag")).toBe(`"${f.pdfSha}"`)
    expect(pdfRangeRes.headers.get("content-range")).toBe(`bytes 0-15/${String(f.pdfBytes.byteLength)}`)
    expect(Buffer.from(await pdfRangeRes.arrayBuffer())).toEqual(Buffer.from(f.pdfBytes.subarray(0, 16)))

    const trashRes = await f.dispatch(authReq(`/v1/documents/${f.docId}`, { method: "DELETE" }))
    expect(trashRes.status).toBe(202)

    expect((await f.dispatch(authReq(cropUrl))).status).toBe(404)
    expect((await f.dispatch(authReq(assetUrl))).status).toBe(404)
    expect((await f.dispatch(authReq(pdfUrl))).status).toBe(404)
    expect((await f.dispatch(authReq(pdfUrl, { headers: { range: "bytes=0-15" } }))).status).toBe(404)
  })
})
