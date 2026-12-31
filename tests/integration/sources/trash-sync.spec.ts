import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { PdfProcessor } from "../../../core/application/ports/pdf"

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

describe("sources/trash-sync", () => {
  it("AC-27@M5: a document in the trash is not re-ingested by sync; after purge a file at its locator with its sha256 is skipped purged_source_present, while a changed file becomes a new document", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-trash-sync-"))
    const watchDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-watch-trash-"))
    dirs.push(dir, watchDir)

    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const pdfV1 = new TextEncoder().encode("%PDF-1.4\nversion-one-content\n%%EOF")
    const pdfV1Sha = createHash("sha256").update(pdfV1).digest("hex")
    const pdfV2 = new TextEncoder().encode("%PDF-1.4\nversion-two-changed-content\n%%EOF")
    writeFileSync(path.join(watchDir, "report.pdf"), pdfV1)

    const stubPdf: PdfProcessor = {
      preflight: () =>
        Promise.resolve({
          pageCount: 2,
          encrypted: false,
          sandboxLevel: "limited",
          pageSizes: new Map([[1, { w: 612, h: 792 }], [2, { w: 612, h: 792 }]]),
        }),
      renderPages: () => Promise.resolve([]),
      extractText: () => Promise.resolve([]),
      renderPageGrayPixels: () => Promise.resolve(null),
    }
    const container = compose(config, { clock, role: "worker", pdf: stubPdf })
    try {
      const wsId = prepared.defaultWorkspaceId
      const principal = await container.localPrincipal.getLocalPrincipal()
      const src = await must(container.services.ingest).createFolderSource(
        principal,
        {
          name: "watched",
          rootPath: watchDir,
        },
        { requestId: "src-1" },
      )
      const lease = await container.leases.acquire("blobs", "seed:1", 60_000)
      await container.blobs.put(
        { workspaceId: wsId, actor: { kind: "user", userId: prepared.localUserId }, requestId: "seed" },
        must(lease),
        pdfV1,
        { mime: "application/pdf", maxBytes: 1024 * 1024 },
      )
      const docId = container.idGen.next("doc")
      const dvId = container.idGen.next("dv")
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'report.pdf', 'Report', ?, ?)").run(wsId, docId, src.id, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfV1Sha, pdfV1.byteLength, now)
      })
      await container.leases.release("blobs", "seed:1", must(lease).epoch)

      // 1. Document in trash: sync must not re-ingest it
      const syncTrashed = await must(container.services.ingest).runSourceSyncJob(
        { workspaceId: wsId, requestId: "sync-1" },
        { sourceId: src.id },
      )
      expect(syncTrashed.enqueued).toBe(0)
      expect(syncTrashed.unchanged).toBe(1)

      // 2. Purge the document (writes tombstone with locator + sha256)
      await must(container.services.deletion).purgeDocument(
        { workspaceId: wsId, documentId: docId, ownerId: "purge:1", deletedBy: prepared.localUserId },
      )

      // Same file still on disk -> skipped as purged_source_present
      const syncPurged = await must(container.services.ingest).runSourceSyncJob(
        { workspaceId: wsId, requestId: "sync-2" },
        { sourceId: src.id },
      )
      expect(syncPurged.enqueued).toBe(0)
      expect(syncPurged.purgedSourcePresent).toContain("report.pdf")

      // 3. Replace with changed file -> becomes a new document
      writeFileSync(path.join(watchDir, "report.pdf"), pdfV2)
      const syncChanged = await must(container.services.ingest).runSourceSyncJob(
        { workspaceId: wsId, requestId: "sync-3" },
        { sourceId: src.id },
      )
      expect(syncChanged.enqueued).toBe(1)
    } finally {
      await container.close()
    }
  })
})
