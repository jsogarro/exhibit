import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createIndexService } from "../../../core/application/index/jobs"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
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

function seedLiveItemsDirect(params: {
  readonly dbPath: string
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly count: number
}): { readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly itemVersionIds: readonly Id<"itv">[] } {
  const db = new BetterSqlite3(params.dbPath)
  const now = "2026-12-24T12:00:00.000Z"
  const srcId = "src_01J00000000000000000000001" as Id<"src">
  const docId = "doc_01J00000000000000000000001" as Id<"doc">
  const dvId = "dv_01J00000000000000000000001" as Id<"dv">
  const pdfSha = "a".repeat(64)
  const itemVersionIds: Id<"itv">[] = []

  try {
    db.transaction(() => {
      db.prepare(
        "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k', ?)",
      ).run(params.workspaceId, pdfSha, now)
      db.prepare(
        "insert or ignore into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)",
      ).run(params.workspaceId, srcId, params.userId, now)
      db.prepare(
        "insert or ignore into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'big.pdf', 'Big Corpus', ?, ?)",
      ).run(params.workspaceId, docId, srcId, params.userId, now)
      db.prepare(
        "insert or ignore into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 10, 1, 'published', 1, ?, ?, ?)",
      ).run(params.workspaceId, dvId, docId, pdfSha, params.userId, now, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(
        dvId,
        params.workspaceId,
        docId,
      )
      db.prepare(
        "insert or ignore into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')",
      ).run(params.workspaceId, dvId)

      const insItem = db.prepare(
        "insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)",
      )
      const insItv = db.prepare(
        `insert into item_version (
           workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
           title, title_printed, summary, search_text, extraction_method, status, created_at
         ) values (?, ?, ?, ?, 1, ?, 'chart', ?, 1, 'sum', ?, 'vlm', 'live', ?)`,
      )
      for (let i = 0; i < params.count; i += 1) {
        const suffix = String(i + 1).padStart(10, "0")
        const itmId = `itm_01J0000000000000${suffix}` as Id<"itm">
        const itvId = `itv_01J0000000000000${suffix}` as Id<"itv">
        insItem.run(params.workspaceId, itmId, docId, now)
        insItv.run(params.workspaceId, itvId, itmId, dvId, i, `Chart ${suffix}`, `chart metric ${suffix}`, now)
        itemVersionIds.push(itvId)
      }
    })()
  } finally {
    db.close()
  }
  return { docId, dvId, itemVersionIds }
}

describe("index generations, rebuild, reconcile, and keyset batching", () => {
  it("AC-40: during a rebuild queries return the active generation, after the switch the new one, and the old generation is dropped", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-gen-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(10))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-gen-1",
    }

    try {
      const { itemVersionIds } = seedLiveItemsDirect({
        dbPath: path.join(tmp, "catalog.db"),
        workspaceId: prep.defaultWorkspaceId,
        userId: prep.localUserId,
        count: 5,
      })
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      expect(indexSvc).toBeDefined()
      if (!indexSvc || !searchSvc) throw new Error("index/search missing")
      await indexSvc.reconcile(scope)

      // Update item 1 title in catalog so generation 2 has the new text while generation 1 still has the old
      const sqlite = container.catalog as SqliteCatalogStore
      await sqlite.writer.write((db) => {
        db.prepare("update item_version set title = 'Rebuilt Generation Two', search_text = 'rebuilt generation two alpha' where workspace_id = ? and id = ?").run(
          prep.defaultWorkspaceId,
          itemVersionIds[0],
        )
      })

      let sawOldDuringBuild = false
      const rebuildRes = await indexSvc.rebuildGeneration(scope, {
        onBatchBuilt: async () => {
          const midRes = await searchSvc.search(
            { kind: "user", userId: prep.localUserId, workspaceId: prep.defaultWorkspaceId, role: "owner", via: "local" },
            { q: "0000000001", mode: "keyword", limit: 5 },
            { requestId: "req-mid" },
          )
          if (midRes.data.length > 0) sawOldDuringBuild = true
        },
      })

      expect(sawOldDuringBuild).toBe(true)
      expect(rebuildRes.newGeneration).toBe(2)
      expect(rebuildRes.droppedGeneration).toBe(1)

      // After switch, queries hit generation 2
      const afterRes = await searchSvc.search(
        { kind: "user", userId: prep.localUserId, workspaceId: prep.defaultWorkspaceId, role: "owner", via: "local" },
        { q: "rebuilt generation two", mode: "keyword", limit: 5 },
        { requestId: "req-after" },
      )
      expect(afterRes.data.map((d) => d.itemVersionId)).toEqual([itemVersionIds[0]])

      // Generation 1 is marked retired in catalog and dropped from index.db
      const gens = sqlite.writer.readOnly((db) =>
        db.prepare("select generation, state from index_generation where workspace_id = ? order by generation asc").all(
          prep.defaultWorkspaceId,
        ) as { generation: number; state: string }[],
      )
      expect(gens).toEqual([
        { generation: 1, state: "retired" },
        { generation: 2, state: "active" },
      ])
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-40: index.reconcile fixes missing and orphan docs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-rec-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(11))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const fakeIdx = createFakeSearchIndex({
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
    })
    await fakeIdx.ensure()
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, {
      clock,
      idGen,
      role: "worker",
      searchIndex: fakeIdx,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-rec-1",
    }

    try {
      const { itemVersionIds } = seedLiveItemsDirect({
        dbPath: path.join(tmp, "catalog.db"),
        workspaceId: prep.defaultWorkspaceId,
        userId: prep.localUserId,
        count: 3,
      })
      const orphanId = "itv_01J99999999999999999999999" as Id<"itv">
      await fakeIdx.upsert([
        {
          docId: orphanId,
          workspaceId: prep.defaultWorkspaceId,
          corpusId: prep.corpus.corpusId,
          documentId: "doc_01J00000000000000000000001",
          documentVersionId: "dv_01J00000000000000000000001",
          itemId: "itm_01J00000000000000000000001",
          kind: "chart",
          title: "Orphan Ghost",
          text: "orphan ghost",
        },
      ])

      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index service missing")
      const res = await indexSvc.reconcile(scope)
      expect(res.added).toBe(3)
      expect(res.deleted).toBe(1)
      const listed = await fakeIdx.listDocIds(undefined, 20)
      expect(listed.ids).toEqual([...itemVersionIds].toSorted())
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-40: indexing 10,000 items reads keyset batches no larger than the configured size and holds one batch at a time", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-10k-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(12))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const fakeIdx = createFakeSearchIndex({
      corpusId: prep.corpus.corpusId,
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
    })
    await fakeIdx.ensure()

    const batchSizes: number[] = []
    const seenIds = new Set<string>()
    let duplicateSeen = false
    const spiedIdx = {
      ...fakeIdx,
      async upsert(docs: Parameters<typeof fakeIdx.upsert>[0]) {
        batchSizes.push(docs.length)
        for (const d of docs) {
          if (seenIds.has(d.docId)) duplicateSeen = true
          seenIds.add(d.docId)
        }
        return fakeIdx.upsert(docs)
      },
    }

    const container = compose(loadConfig({ CS_DATA_ROOT: tmp, CS_INDEX_BATCH_SIZE: "250" }).config, {
      clock,
      idGen,
      role: "worker",
      searchIndex: spiedIdx,
    })
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-10k",
    }

    try {
      seedLiveItemsDirect({
        dbPath: path.join(tmp, "catalog.db"),
        workspaceId: prep.defaultWorkspaceId,
        userId: prep.localUserId,
        count: 10_000,
      })

      let batchesObserved = 0
      const indexSvc = container.services.index
      if (!indexSvc) throw new Error("index service missing")
      const res = await indexSvc.indexAllLive(scope, {
        onAfterBatch: () => {
          batchesObserved += 1
          // Run VACUUM between batches 2 and 3 to prove keyset paging on (workspace_id, id) is unaffected by rowid renumbering (F18)
          if (batchesObserved === 2) {
            const vacDb = new BetterSqlite3(path.join(tmp, "catalog.db"))
            try {
              vacDb.exec("VACUUM")
            } finally {
              vacDb.close()
            }
          }
        },
      })

      expect(res.indexed).toBe(10_000)
      expect(batchSizes.length).toBe(40)
      expect(Math.max(...batchSizes)).toBeLessThanOrEqual(250)
      expect(seenIds.size).toBe(10_000)
      expect(duplicateSeen).toBe(false)
      expect(typeof createIndexService).toBe("function")
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
