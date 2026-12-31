import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { nodeHasher } from "../../../core/adapters/hash"
import { createSqliteSearchIndex, vecTableNameForGeneration } from "../../../core/adapters/search-sqlite"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"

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

interface SyntheticItemSeed {
  readonly id: Id<"itv">
  readonly itemId: Id<"itm">
  readonly title: string
  readonly searchText: string
  readonly axisHint: number
}

const SYNTHETIC_ITEMS: readonly SyntheticItemSeed[] = [
  {
    id: "itv_01J000000000000000000010E1",
    itemId: "itm_01J000000000000000000010E1",
    title: "Synthetic Alpha Revenue",
    searchText: "synthetic alpha metric quarterly revenue",
    axisHint: 0,
  },
  {
    id: "itv_01J000000000000000000010E2",
    itemId: "itm_01J000000000000000000010E2",
    title: "Synthetic Beta Margin",
    searchText: "synthetic beta operating margin trend",
    axisHint: 1,
  },
  {
    id: "itv_01J000000000000000000010E3",
    itemId: "itm_01J000000000000000000010E3",
    title: "Synthetic Gamma Liquidity",
    searchText: "synthetic gamma liquidity buffer ratio",
    axisHint: 2,
  },
  {
    id: "itv_01J000000000000000000010E4",
    itemId: "itm_01J000000000000000000010E4",
    title: "Synthetic Delta Deposits",
    searchText: "synthetic delta retail deposit mix",
    axisHint: 3,
  },
]

function hintForText(text: string): number {
  const lower = text.toLowerCase()
  if (lower.includes("alpha")) return 0
  if (lower.includes("beta")) return 1
  if (lower.includes("gamma")) return 2
  return 3
}

function makeUnitVec(dims: number, hotIdx: number): Float32Array {
  const vec = new Float32Array(dims)
  vec[hotIdx % dims] = 1
  return vec
}

function seedCatalogItems(params: {
  readonly dbPath: string
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly items: readonly SyntheticItemSeed[]
}): { readonly docId: Id<"doc">; readonly dvId: Id<"dv"> } {
  const db = new BetterSqlite3(params.dbPath)
  const now = "2026-12-26T12:00:00.000Z"
  const srcId = "src_01J000000000000000000010E1" as Id<"src">
  const docId = "doc_01J000000000000000000010E1" as Id<"doc">
  const dvId = "dv_01J000000000000000000010E1" as Id<"dv">
  const pdfSha = "e".repeat(64)

  try {
    db.transaction(() => {
      db.prepare(
        "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k', ?)",
      ).run(params.workspaceId, pdfSha, now)
      db.prepare(
        "insert or ignore into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)",
      ).run(params.workspaceId, srcId, params.userId, now)
      db.prepare(
        "insert or ignore into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'embed.pdf', 'Synthetic Embed Doc', ?, ?)",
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
         ) values (?, ?, ?, ?, 1, ?, 'chart', ?, 1, '', ?, 'vlm', 'live', ?)`,
      )
      params.items.forEach((item, idx) => {
        insItem.run(params.workspaceId, item.itemId, docId, now)
        insItv.run(params.workspaceId, item.id, item.itemId, dvId, idx, item.title, item.searchText, now)
      })
    })()
  } finally {
    db.close()
  }
  return { docId, dvId }
}

async function setupLegacy1536DataRoot(opts: {
  readonly prefix: string
  readonly seed: number
  readonly batchSize?: string
  readonly requestId: string
  readonly queryTextForCache?: string
}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  const clock = { now: () => new Date("2026-12-27T09:30:00.000Z") }
  const idGen = createIdGen(clock, seededEntropy(opts.seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const { docId, dvId } = seedCatalogItems({
    dbPath: path.join(tmp, "catalog.db"),
    workspaceId: prep.defaultWorkspaceId,
    userId: prep.localUserId,
    items: SYNTHETIC_ITEMS,
  })

  // Seed generation 1 at 1,536 dims (pre-10e data root)
  const indexDbPath = path.join(tmp, "index", "index.db")
  const legacyIdx = createSqliteSearchIndex({
    dbPath: indexDbPath,
    corpusId: prep.corpus.corpusId,
    generation: 1,
    dims: 1536,
    modelFingerprint: "openai/text-embedding-3-small:1536",
    useWorkerThread: false,
  })
  try {
    await legacyIdx.ensure()
    await legacyIdx.upsert(
      SYNTHETIC_ITEMS.map((item) => ({
        docId: item.id,
        workspaceId: prep.defaultWorkspaceId,
        corpusId: prep.corpus.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: item.itemId,
        kind: "chart" as const,
        title: item.title,
        text: item.searchText,
        vector: makeUnitVec(1536, item.axisHint),
      })),
    )
  } finally {
    await legacyIdx.close()
  }

  // Pre-seed embeddings.db with 1,536-dim cache rows for every item text (and optional query text)
  const cacheDbPath = path.join(tmp, "cache", "embeddings.db")
  const cache = createSqliteEmbedCache({ dbPath: cacheDbPath, role: "worker" })
  try {
    for (const item of SYNTHETIC_ITEMS) {
      const embedText = `${item.title} ${item.searchText}`
      await cache.putWithOwner({
        workspaceId: prep.defaultWorkspaceId,
        documentVersionId: dvId,
        model: "openai/text-embedding-3-small",
        dims: 1536,
        inputSha256: nodeHasher.sha256(embedText),
        vector: makeUnitVec(1536, item.axisHint),
      })
    }
    if (opts.queryTextForCache) {
      await cache.put({
        workspaceId: prep.defaultWorkspaceId,
        model: "openai/text-embedding-3-small",
        dims: 1536,
        inputSha256: nodeHasher.sha256(opts.queryTextForCache),
        vector: makeUnitVec(1536, 0),
      })
    }
  } finally {
    cache.close()
  }

  const scope: WorkspaceScope = {
    workspaceId: prep.defaultWorkspaceId,
    actor: { kind: "user", userId: prep.localUserId },
    requestId: opts.requestId,
  }
  const principal = {
    kind: "user" as const,
    userId: prep.localUserId,
    workspaceId: prep.defaultWorkspaceId,
    role: "owner" as const,
    via: "local" as const,
  }
  return { tmp, clock, idGen, prep, docId, dvId, indexDbPath, scope, principal }
}

describe("256-dim embedding switch and AC-40 generation rebuild", () => {
  it("rebuilds a 1536-dim generation into 256 dims via reconcile, validates 256-dim wire responses, and skips 1536-dim embed cache", async () => {
    const queryText = "synthetic alpha metric"
    const { tmp, clock, idGen, prep, dvId, indexDbPath, scope, principal } =
      await setupLegacy1536DataRoot({
        prefix: "exhibit-w10e-rec-",
        seed: 1051,
        requestId: "req-w10e-reconcile",
        queryTextForCache: queryText,
      })

    const receivedBodies: { readonly model?: string; readonly dimensions?: number; readonly input?: unknown }[] = []
    let forceWrongDims: number | null = null

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          readonly model?: string
          readonly dimensions?: number
          readonly input?: string | readonly string[]
        }
        receivedBodies.push(body)
        const inputs: readonly string[] = typeof body.input === "string" ? [body.input] : (body.input ?? [])
        const outDims = forceWrongDims ?? body.dimensions ?? 1536
        const data = inputs.map((text, idx) => ({
          object: "embedding",
          index: idx,
          embedding: Array.from(makeUnitVec(outDims, hintForText(text))),
        }))
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            object: "list",
            model: body.model ?? "openai/text-embedding-3-small",
            data,
            usage: { prompt_tokens: inputs.length * 8, cost: 0.00001 },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`

    const config = loadConfig({ CS_DATA_ROOT: tmp, CS_MODEL_BASE_URL: baseUrl }).config
    const container = compose(config, {
      clock,
      idGen,
      role: "worker",
      gatewayTransport: createOpenRouterTransport({ baseUrl, apiKey: "test-key", retryAttempts: 1 }),
    })

    try {
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      expect(indexSvc).toBeDefined()
      expect(searchSvc).toBeDefined()
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      // 1. Existing 1536-dim generation is detected by needsRebuild() without throwing on open/ensure
      expect(container.searchIndex.info.dims).toBe(1536)
      expect(container.searchIndex.info.modelFingerprint).toBe("openai/text-embedding-3-small:1536")
      expect(await container.searchIndex.needsRebuild?.()).toEqual({
        required: true,
        reason: "dims_mismatch",
        currentDims: 1536,
        expectedDims: 256,
      })

      // 2. reconcile() triggers AC-40 rebuild into generation 2 at 256 dims and drops generation 1
      const recRes = await indexSvc.reconcile(scope)
      expect(recRes.rebuilt).toBe(true)
      expect(recRes.newGeneration).toBe(2)
      expect(recRes.droppedGeneration).toBe(1)
      expect(recRes.added).toBe(SYNTHETIC_ITEMS.length)

      // 3. Verify vec_g1 is dropped, vec_g2 has FLOAT[256], and generation metadata pins 256
      const idxDb = new BetterSqlite3(indexDbPath, { readonly: true })
      try {
        expect(
          idxDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(vecTableNameForGeneration(1)),
        ).toBeUndefined()
        const vec2Sql = (
          idxDb
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(vecTableNameForGeneration(2)) as { readonly sql: string }
        ).sql
        expect(vec2Sql).toContain("FLOAT[256]")
        const genMeta = idxDb
          .prepare("SELECT generation, dims, model_fingerprint FROM search_generation_meta ORDER BY generation ASC")
          .all() as { readonly generation: number; readonly dims: number; readonly model_fingerprint: string }[]
        expect(genMeta).toEqual([
          { generation: 2, dims: 256, model_fingerprint: "openai/text-embedding-3-small:256" },
        ])
      } finally {
        idxDb.close()
      }

      const sqlite = container.catalog as SqliteCatalogStore
      const catalogGens = sqlite.writer.readOnly(
        (db) =>
          db
            .prepare("select generation, state, dims, model_fingerprint from index_generation where workspace_id = ? order by generation asc")
            .all(prep.defaultWorkspaceId) as {
              readonly generation: number
              readonly state: string
              readonly dims: number
              readonly model_fingerprint: string
            }[],
      )
      expect(catalogGens).toEqual([
        { generation: 1, state: "retired", dims: 1536, model_fingerprint: "openai/text-embedding-3-small:1536" },
        { generation: 2, state: "active", dims: 256, model_fingerprint: "openai/text-embedding-3-small:256" },
      ])

      // 4. Subsequent reconcile does not rebuild again
      const recAgain = await indexSvc.reconcile(scope)
      expect(recAgain.rebuilt).toBeUndefined()

      // 5. Provider returning 1536 dims when 256 is expected is rejected by response validation
      forceWrongDims = 1536
      const badVecRes = await indexSvc.indexVectorsForVersion(scope, dvId)
      expect(badVecRes.vectorState).toBe("failed")
      expect(receivedBodies).toHaveLength(1)
      expect(receivedBodies[0].dimensions).toBe(256)

      // 6. Provider returning 256 dims succeeds, skips pre-seeded 1536-dim cache entries, and caches at 256 dims
      forceWrongDims = null
      const okVecRes = await indexSvc.indexVectorsForVersion(scope, dvId)
      expect(okVecRes.vectorState).toBe("ready")
      expect(okVecRes.embedded).toBe(SYNTHETIC_ITEMS.length)
      expect(okVecRes.cacheHits).toBe(0)
      expect(receivedBodies).toHaveLength(2)
      expect(receivedBodies[1].dimensions).toBe(256)

      // 7. Re-running indexVectorsForVersion hits the 256-dim cache with zero new gateway calls
      const cachedVecRes = await indexSvc.indexVectorsForVersion(scope, dvId)
      expect(cachedVecRes.vectorState).toBe("ready")
      expect(cachedVecRes.cacheHits).toBe(SYNTHETIC_ITEMS.length)
      expect(receivedBodies).toHaveLength(2)

      // 8. Semantic query skips pre-seeded 1536-dim query cache, requests dimensions=256, and matches alpha
      const semRes = await searchSvc.search(principal, { q: queryText, mode: "semantic", limit: 5 }, { requestId: "r-sem-256" })
      expect(receivedBodies).toHaveLength(3)
      expect(receivedBodies[2].dimensions).toBe(256)
      expect(semRes.meta.degraded).toBe(false)
      expect(semRes.data[0]?.itemVersionId).toBe(SYNTHETIC_ITEMS[0].id)
    } finally {
      await container.close()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }

    // 9. Re-opening the data root picks generation 2 at 256 dims cleanly with no rebuild needed
    const reopened = compose(config, { clock, idGen, role: "web" })
    try {
      expect(reopened.searchIndex.info.generation).toBe(2)
      expect(reopened.searchIndex.info.dims).toBe(256)
      expect(reopened.searchIndex.info.modelFingerprint).toBe("openai/text-embedding-3-small:256")
      expect((await reopened.searchIndex.needsRebuild?.())?.required).toBe(false)
    } finally {
      await reopened.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-40: during a 1536-to-256 rebuild queries keep hitting active gen 1 without altering vec_g1 until gen 2 switches active", async () => {
    const { tmp, clock, idGen, indexDbPath, scope, principal } = await setupLegacy1536DataRoot({
      prefix: "exhibit-w10e-ac40-",
      seed: 1052,
      batchSize: "2",
      requestId: "req-w10e-mid",
    })

    const config = loadConfig({ CS_DATA_ROOT: tmp, CS_INDEX_BATCH_SIZE: "2" }).config
    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      const midObservations: { readonly hits: number; readonly vec1Present: boolean }[] = []
      const rebuilt = await indexSvc.rebuildGeneration(scope, {
        onBatchBuilt: async () => {
          const mid = await searchSvc.search(principal, { q: "alpha", mode: "keyword", limit: 5 }, { requestId: "r-mid" })
          const roDb = new BetterSqlite3(indexDbPath, { readonly: true })
          try {
            const vec1 = roDb
              .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
              .get(vecTableNameForGeneration(1)) as { readonly sql: string } | undefined
            midObservations.push({
              hits: mid.data.length,
              vec1Present: Boolean(vec1?.sql.includes("FLOAT[1536]")),
            })
          } finally {
            roDb.close()
          }
        },
      })

      expect(midObservations.length).toBeGreaterThanOrEqual(1)
      expect(midObservations.every((o) => o.hits === 1 && o.vec1Present)).toBe(true)
      expect(rebuilt.newGeneration).toBe(2)
      expect(rebuilt.droppedGeneration).toBe(1)

      const after = await searchSvc.search(principal, { q: "alpha", mode: "keyword", limit: 5 }, { requestId: "r-after" })
      expect(after.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[0].id])
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
