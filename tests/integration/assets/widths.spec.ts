import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"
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

const TEST_TOKEN = "b".repeat(64)

describe("integration/assets/widths", () => {
  it("api: /crop?w=500 serves the 640 variant and w=5000 the largest", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-widths-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const srcImg = new Uint8Array(
        await sharp({ create: { width: 2000, height: 1000, channels: 3, background: { r: 10, g: 120, b: 60 } } })
          .png()
          .toBuffer(),
      )
      const sha = createHash("sha256").update(srcImg).digest("hex")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 crop-widths")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(scope, must(lease), srcImg, { mime: "image/png", maxBytes: 10 * 1024 * 1024 })
      await container.blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })

      const srcId = container.idGen.next("src")
      const docId = container.idGen.next("doc")
      const dvId = container.idGen.next("dv")
      const itmId = container.idGen.next("itm")
      const itvId = container.idGen.next("itv")
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'w.pdf', 'W', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dvId, sha)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itmId, docId, now)
        db.prepare(
          `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, status, created_at)
           values (?, ?, ?, ?, 1, 1, 'chart', 'Width Chart', 1, 'sum', ?, 'width chart', 'stage1', 'live', ?)`,
        ).run(wsId, itvId, itmId, dvId, sha, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const res500 = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/crop?w=500`, {
        headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
      }))
      expect(res500.status).toBe(200)
      const meta500 = await sharp(Buffer.from(await res500.arrayBuffer())).metadata()
      expect(meta500.width).toBe(640)

      const res5000 = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${itmId}/crop?w=5000`, {
        headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
      }))
      expect(res5000.status).toBe(200)
      const meta5000 = await sharp(Buffer.from(await res5000.arrayBuffer())).metadata()
      expect(meta5000.width).toBe(1920)
    } finally {
      await container.close()
    }
  })
})
