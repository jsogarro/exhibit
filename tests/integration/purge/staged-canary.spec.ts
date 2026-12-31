import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createLeaseCoordinator, createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runDocumentPurge } from "../../../core/application/deletion/purge"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("purge/staged-canary", () => {
  it("AC-36: [r7#7] a never-published canary version's blobs are listed and deleted", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-staged-canary-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const coord = createLeaseCoordinator({ leases, clock, ttlMs: 60_000, maxWaitMs: 5_000 })

    try {
      const wsId = prepared.defaultWorkspaceId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: prepared.localUserId }, requestId: "r7-7" }
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const pubDvId = idGen.next("dv")
      const stagedDvId = idGen.next("dv")

      const pubPdf = new TextEncoder().encode("%PDF-1.4 canary-pub-pdf")
      const stagedPdf = new TextEncoder().encode("%PDF-1.4 canary-staged-never-published-pdf")
      const stagedRender = new TextEncoder().encode("CANARY_STAGED_PAGE_RENDER_BYTES")
      const stagedRenderSha = createHash("sha256").update(stagedRender).digest("hex")
      const stagedPdfSha = createHash("sha256").update(stagedPdf).digest("hex")
      const pubPdfSha = createHash("sha256").update(pubPdf).digest("hex")

      await coord.withLease({ name: "blobs", ownerId: "seed:1" }, async (lease) => {
        await blobs.put(scope, lease, pubPdf, { mime: "application/pdf", maxBytes: 1024 * 1024 })
        await blobs.put(scope, lease, stagedPdf, { mime: "application/pdf", maxBytes: 1024 * 1024 })
        await blobs.put(scope, lease, stagedRender, { mime: "image/jpeg", maxBytes: 1024 * 1024 })
        await store.writer.write((db) => {
          const now = clock.now().toISOString()
          db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'canary.pdf', 'Canary', ?)").run(wsId, docId, srcId, now)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, pubDvId, docId, pubPdfSha, pubPdf.byteLength, now)
          db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(pubDvId, wsId, docId)
          // Never-published staged version (canceled after renders were put)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 2, ?, ?, 'extracting', ?)").run(wsId, stagedDvId, docId, stagedPdfSha, stagedPdf.byteLength, now)
          db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, render_sha256, status) values (?, ?, 1, ?, ?, 'pending')").run(wsId, stagedDvId, stagedRenderSha, stagedRenderSha)
        })
      })

      expect(await blobs.exists(scope, stagedRenderSha)).toBe(true)
      expect(await blobs.exists(scope, stagedPdfSha)).toBe(true)

      const res = await runDocumentPurge(
        { dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen, leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000 },
        { workspaceId: wsId, documentId: docId, ownerId: "purge:1", deletedBy: prepared.localUserId },
      )

      expect(res.listedBlobHashes).toContain(stagedPdfSha)
      expect(res.listedBlobHashes).toContain(stagedRenderSha)
      expect(await blobs.exists(scope, stagedPdfSha)).toBe(false)
      expect(await blobs.exists(scope, stagedRenderSha)).toBe(false)
      expect(await blobs.exists(scope, pubPdfSha)).toBe(false)
    } finally {
      store.close()
    }
  })
})
