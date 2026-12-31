import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runDocumentPurge } from "../../../core/application/deletion/purge"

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

describe("purge/in-flight", () => {
  it("AC-36: a third document's ingest holding blobs, which re-put a render the canary shares, keeps it, and the third document publishes with it", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-inflight-blob-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })

    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "inf" }
      const now = clock.now().toISOString()

      const sharedRender = new TextEncoder().encode("SHARED_RENDER_INFLIGHT_DOC3")
      const sharedSha = createHash("sha256").update(sharedRender).digest("hex")
      const pdfCanary = new TextEncoder().encode("%PDF-1.4 canary")
      const pdf3 = new TextEncoder().encode("%PDF-1.4 doc3")
      const shaCanary = createHash("sha256").update(pdfCanary).digest("hex")
      const sha3 = createHash("sha256").update(pdf3).digest("hex")

      const srcId = idGen.next("src")
      const docCanary = idGen.next("doc")
      const dvCanary = idGen.next("dv")
      const doc3 = idGen.next("doc")
      const dv3 = idGen.next("dv")

      const seedLease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(seedLease), sharedRender, { mime: "image/jpeg", maxBytes: 1024 })
      await blobs.put(scope, must(seedLease), pdfCanary, { mime: "application/pdf", maxBytes: 1024 })
      await blobs.put(scope, must(seedLease), pdf3, { mime: "application/pdf", maxBytes: 1024 })
      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, 'can.pdf', 'Can', ?, ?)").run(wsId, docCanary, srcId, now, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvCanary, docCanary, shaCanary, pdfCanary.byteLength, now)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dvCanary, sharedSha)

        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'd3.pdf', 'Doc3', ?)").run(wsId, doc3, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'extracting', ?)").run(wsId, dv3, doc3, sha3, pdf3.byteLength, now)
      })
      await leases.release("blobs", "seed:1", must(seedLease).epoch)

      // Third document's ingest holds blobs lease, has re-put the shared render, has not yet committed its page row
      const ingestLease = await leases.acquire("blobs", "ingest-doc3:1", 60_000)
      expect(ingestLease).not.toBeNull()
      await blobs.put(scope, must(ingestLease), sharedRender, { mime: "image/jpeg", maxBytes: 1024 })

      // Start canary purge while ingest-doc3 holds blobs
      const purgePromise = runDocumentPurge(
        {
          dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
          leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
          sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 15))),
        },
        { workspaceId: wsId, documentId: docCanary, ownerId: "purge:can", deletedBy: usrId },
      )

      // Wait briefly so purge finishes its catalog tx and blocks waiting for 'blobs'
      await new Promise((r) => setTimeout(r, 40))

      // Third document commits its page row naming sharedSha and publishes, then releases blobs lease
      await store.writer.write((db) => {
        db.prepare("insert into page (workspace_id, document_version_id, page_no, image_sha256, status) values (?, ?, 1, ?, 'ok')").run(wsId, dv3, sharedSha)
        db.prepare("update document_version set state = 'published' where workspace_id = ? and id = ?").run(wsId, dv3)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dv3, wsId, doc3)
      })
      await leases.release("blobs", "ingest-doc3:1", must(ingestLease).epoch)

      await purgePromise

      // Shared render is kept and third document is published with it
      expect(await blobs.exists(scope, sharedSha)).toBe(true)
      expect(await blobs.exists(scope, shaCanary)).toBe(false)
      const doc3Row = store.writer.readOnly((db) =>
        db.prepare("select published_version_id from document where workspace_id = ? and id = ?").get(wsId, doc3) as { published_version_id: string | null },
      )
      expect(doc3Row.published_version_id).toBe(dv3)

      // Stale-epoch deleteUnreferenced refuses before unlinking any file
      const staleHandle = { name: "blobs", ownerId: "stale:1", epoch: 1, expiresAt: "2026-12-24T13:00:00.000Z" }
      await expect(blobs.deleteUnreferenced(staleHandle, [sharedSha])).rejects.toThrow(/lease/i)
      expect(await blobs.exists(scope, sharedSha)).toBe(true)
    } finally {
      store.close()
    }
  })
})
