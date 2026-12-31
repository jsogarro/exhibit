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

const TEST_TOKEN = "d".repeat(64)

describe("integration/documents/pdf", () => {
  it("api: GET /v1/documents/{id}/versions/{vid}/pdf streams that version's PDF with Range support, 404 for another workspace or a purged version", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-doc-pdf-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, { clock, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const otherWsId = container.idGen.next("ws")
      const scopeA = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed" }
      const scopeB = { workspaceId: otherWsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "seed-b" }
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nSTREAM_RANGE_CONTENT_0123456789\n%%EOF")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(scopeA, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      const srcId = container.idGen.next("src")
      const docA = container.idGen.next("doc")
      const dvA = container.idGen.next("dv")
      const srcB = container.idGen.next("src")
      const docB = container.idGen.next("doc")
      const dvB = container.idGen.next("dv")

      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into workspace (id, slug, name, created_at) values (?, 'ws-b', 'B', ?)").run(otherWsId, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'a.pdf', 'A', ?)").run(wsId, docA, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvA, docA, pdfSha, pdfBytes.byteLength, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvA, wsId, docA)
      })
      await container.blobs.put(scopeB, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'ub', '{}', ?)").run(otherWsId, srcB, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'b.pdf', 'B', ?)").run(otherWsId, docB, srcB, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(otherWsId, dvB, docB, pdfSha, pdfBytes.byteLength, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const fullRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}/versions/${dvA}/pdf`, { headers: hdrs }))
      expect(fullRes.status).toBe(200)
      expect(fullRes.headers.get("content-type")).toBe("application/pdf")
      expect(await fullRes.text()).toContain("STREAM_RANGE_CONTENT")

      const rangeRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}/versions/${dvA}/pdf`, {
        headers: { ...hdrs, range: "bytes=0-7" },
      }))
      expect(rangeRes.status).toBe(206)
      expect(await rangeRes.text()).toBe("%PDF-1.4")

      // Foreign workspace -> 404
      const foreignRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docB}/versions/${dvB}/pdf`, { headers: hdrs }))
      expect(foreignRes.status).toBe(404)

      // Missing/purged version -> 404
      const missingRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${docA}/versions/${container.idGen.next("dv")}/pdf`, { headers: hdrs }))
      expect(missingRes.status).toBe(404)
    } finally {
      await container.close()
    }
  })
})
