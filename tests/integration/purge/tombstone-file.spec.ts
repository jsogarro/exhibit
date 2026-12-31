import { createHash } from "node:crypto"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { runDocumentPurge } from "../../../core/application/deletion/purge"
import { repairTombstonesFile, replayTombstonesOnCatalog } from "../../../core/application/deletion/replay"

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

describe("purge/tombstone-file", () => {
  it("AC-36: a worker killed between the purge commit and the tombstones.jsonl append is repaired at the next start, and a restore from an earlier backup still deletes the document", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tmbfile-1-"))
    const restoreDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tmbfile-restore-"))
    dirs.push(dir, restoreDir)

    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const catalogFiles = createSqliteCatalogFiles()

    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "tmb1" }
      const pdfBytes = new TextEncoder().encode("%PDF-1.4 backup-before-purge")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")

      const lease = await leases.acquire("blobs", "seed:1", 60_000)
      await blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 })
      await store.writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'early.pdf', 'Early', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, ?, 'published', ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now)
      })
      await leases.release("blobs", "seed:1", must(lease).epoch)

      // Take an earlier backup snapshot via VACUUM INTO before the purge
      const restoredDbPath = path.join(restoreDir, "catalog.db")
      await catalogFiles.vacuumInto(path.join(dir, "catalog.db"), restoredDbPath)

      // Purge commits, then crashes before appending tombstones.jsonl
      await expect(
        runDocumentPurge(
          {
            dataRoot: dir, writer: store.writer, blobs, leases, clock, idGen,
            leaseTtlMs: 60_000, blobsLeaseWaitMs: 5_000,
            onBeforeTombstoneFileAppend: () => { throw new Error("kill_before_jsonl") },
          },
          { workspaceId: wsId, documentId: docId, ownerId: "purge:tmb", deletedBy: usrId },
        ),
      ).rejects.toThrow("kill_before_jsonl")

      // Next startup repairs tombstones.jsonl from catalog tombstone rows
      const repaired = repairTombstonesFile({ dataRoot: dir, writer: store.writer })
      expect(repaired.appended).toBe(1)

      const tmbFile = path.join(dir, "tombstones.jsonl")
      const lines = readFileSync(tmbFile, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0])).toMatchObject({ entityId: docId, locator: "early.pdf", sha256: pdfSha })

      // Replay tombstones.jsonl onto the earlier restored catalog copy -> deletes the document there too
      const restoreStore = createSqliteCatalogStore({ dbPath: restoredDbPath, clock, idGen, role: "worker" })
      try {
        const replayed = await replayTombstonesOnCatalog({
          tombstonesFilePath: tmbFile,
          writer: restoreStore.writer,
          clock,
          idGen,
        })
        expect(replayed.purgedDocuments).toBe(1)
        const docInRestored = restoreStore.writer.readOnly((db) =>
          db.prepare("select id from document where workspace_id = ? and id = ?").get(wsId, docId),
        )
        expect(docInRestored).toBeUndefined()
      } finally {
        restoreStore.close()
      }
    } finally {
      store.close()
    }
  })

  it("AC-36: a kill mid-append leaves tombstones.jsonl repaired at the next start with no duplicate line", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tmbfile-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    try {
      const wsId = prepared.defaultWorkspaceId
      const t1 = idGen.next("tmb")
      const t2 = idGen.next("tmb")
      const d1 = idGen.next("doc")
      const d2 = idGen.next("doc")
      const now = clock.now().toISOString()

      await store.writer.write((db) => {
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, locator, sha256, compaction, deleted_at) values (?, ?, 'document', ?, '1.pdf', ?, 'done', ?)").run(wsId, t1, d1, "a".repeat(64), now)
        db.prepare("insert into tombstone (workspace_id, id, entity_type, entity_id, locator, sha256, compaction, deleted_at) values (?, ?, 'document', ?, '2.pdf', ?, 'done', ?)").run(wsId, t2, d2, "b".repeat(64), now)
      })

      // First repair writes both lines
      repairTombstonesFile({ dataRoot: dir, writer: store.writer })
      const tmbFile = path.join(dir, "tombstones.jsonl")
      // Simulate mid-append crash: duplicate valid line + trailing partial truncated JSON line
      const validLine = readFileSync(tmbFile, "utf8").split("\n")[0]
      appendFileSync(tmbFile, `${validLine}\n{"id":"${t2}","partial_truncated`, "utf8")

      const rep2 = repairTombstonesFile({ dataRoot: dir, writer: store.writer })
      expect(rep2.truncatedPartialLine).toBe(true)

      const finalLines = readFileSync(tmbFile, "utf8").trim().split("\n")
      expect(finalLines).toHaveLength(2)
      const ids = finalLines.map((l) => (JSON.parse(l) as { id: string }).id)
      expect(new Set(ids).size).toBe(2)
      expect(ids).toContain(t1)
      expect(ids).toContain(t2)
    } finally {
      store.close()
    }
  })
})
