import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("cancellation between index batches", () => {
  it("AC-22@M4: cancellation is honoured between index batches", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-cancel-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(99))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const fakeIdx = createFakeSearchIndex({
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
    })
    await fakeIdx.ensure()

    const container = compose(loadConfig({ CS_DATA_ROOT: tmp, CS_INDEX_BATCH_SIZE: "5" }).config, {
      clock,
      idGen,
      role: "worker",
      searchIndex: fakeIdx,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-cancel-idx",
    }

    try {
      const db = new BetterSqlite3(path.join(tmp, "catalog.db"))
      const now = clock.now().toISOString()
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const sha = "c".repeat(64)
      db.transaction(() => {
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k', ?)").run(prep.defaultWorkspaceId, sha, now)
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'U', '{}', 'active', ?, ?)").run(prep.defaultWorkspaceId, srcId, prep.localUserId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'c.pdf', 'Cancel', ?, ?)").run(prep.defaultWorkspaceId, docId, srcId, prep.localUserId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(prep.defaultWorkspaceId, dvId, docId, sha, prep.localUserId, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, prep.defaultWorkspaceId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(prep.defaultWorkspaceId, dvId)
        for (let i = 0; i < 25; i += 1) {
          const itmId = idGen.next("itm")
          const itvId = idGen.next("itv")
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(prep.defaultWorkspaceId, itmId, docId, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, ?, 'chart', ?, 1, 's', ?, 'vlm', 'live', ?)").run(prep.defaultWorkspaceId, itvId, itmId, dvId, i, `Item ${String(i)}`, `item text ${String(i)}`, now)
        }
      })()
      db.close()

      let batchesRun = 0
      const controller = new AbortController()
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index service missing")
      const res = await indexSvc.indexKeywordForVersion(scope, dvId, {
        signal: controller.signal,
        onAfterBatch: () => {
          batchesRun += 1
          if (batchesRun === 2) {
            controller.abort()
          }
        },
      })
      expect(res.canceled).toBe(true)
      expect(batchesRun).toBe(2)
      expect(res.indexed).toBe(10)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
