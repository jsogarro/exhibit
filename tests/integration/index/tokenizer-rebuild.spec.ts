import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import {
  ftsTableNameForWorkspace,
  ftsViewNameForWorkspace,
} from "../../../core/adapters/search-sqlite/schema"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource, type Id } from "../../../core/domain/ids"
import {
  extractFts5TokenizerFromSql,
  LEGACY_FTS_TOKENIZER,
  SHIPPED_FTS_TOKENIZER,
} from "../../../core/domain/search/tokenizer"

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
}

function seedCatalogItems(params: {
  readonly dbPath: string
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly items: readonly SyntheticItemSeed[]
}): { readonly docId: Id<"doc">; readonly dvId: Id<"dv"> } {
  const db = new BetterSqlite3(params.dbPath)
  const now = "2026-12-26T12:00:00.000Z"
  const srcId = "src_01J000000000000000000010D1" as Id<"src">
  const docId = "doc_01J000000000000000000010D1" as Id<"doc">
  const dvId = "dv_01J000000000000000000010D1" as Id<"dv">
  const pdfSha = "b".repeat(64)

  try {
    db.transaction(() => {
      db.prepare(
        "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'application/pdf', 'k', ?)",
      ).run(params.workspaceId, pdfSha, now)
      db.prepare(
        "insert or ignore into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)",
      ).run(params.workspaceId, srcId, params.userId, now)
      db.prepare(
        "insert or ignore into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'numbers.pdf', 'Synthetic Numbers', ?, ?)",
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
        "insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)",
      )
      const insItv = db.prepare(
        `insert into item_version (
           workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
           title, title_printed, summary, search_text, extraction_method, status, created_at
         ) values (?, ?, ?, ?, 1, ?, 'table', ?, 1, '', ?, 'vlm', 'live', ?)`,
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

/**
 * Builds a realistic pre-w10d index.db at generation 1:
 * - search_generation_meta has NO tokenizer column (pre-10d schema)
 * - doc_fts_..._g1 is created with legacy tokenize='unicode61'
 */
function seedLegacyUnicode61IndexDb(params: {
  readonly indexDbPath: string
  readonly corpusId: string
  readonly workspaceId: Id<"ws">
  readonly docId: Id<"doc">
  readonly dvId: Id<"dv">
  readonly modelFingerprint: string
  readonly dims: number
  readonly items: readonly SyntheticItemSeed[]
}): { readonly ftsTable: string } {
  rmSync(path.dirname(params.indexDbPath), { recursive: true, force: true })
  mkdirSync(path.dirname(params.indexDbPath), { recursive: true })
  const db = new BetterSqlite3(params.indexDbPath)
  const now = "2026-12-26T12:00:00.000Z"
  const ftsTable = ftsTableNameForWorkspace(params.corpusId, params.workspaceId, 1)
  const viewName = ftsViewNameForWorkspace(params.corpusId, params.workspaceId, 1)
  try {
    db.exec(`
      CREATE TABLE search_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        corpus_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE search_generation_meta (
        generation INTEGER PRIMARY KEY,
        namespace TEXT NOT NULL,
        corpus_id TEXT NOT NULL,
        dims INTEGER NOT NULL,
        model_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE search_doc (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
        generation INTEGER NOT NULL,
        doc_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        corpus_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        document_version_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        series_id TEXT,
        edition_period TEXT,
        publisher_id TEXT,
        title TEXT NOT NULL,
        caption TEXT NOT NULL DEFAULT '',
        series_names TEXT NOT NULL DEFAULT '',
        axis_labels TEXT NOT NULL DEFAULT '',
        headers TEXT NOT NULL DEFAULT '',
        cells TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        page_context TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        has_vector INTEGER NOT NULL DEFAULT 0,
        UNIQUE (generation, doc_id)
      );
      CREATE INDEX search_doc_ws_gen ON search_doc (generation, workspace_id, doc_id);
      CREATE TABLE search_fts_registry (
        generation INTEGER NOT NULL,
        workspace_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        view_name TEXT NOT NULL,
        PRIMARY KEY (generation, workspace_id)
      );
      CREATE VIEW "${viewName}" AS
        SELECT seq_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text
        FROM search_doc
        WHERE generation = 1 AND workspace_id = '${params.workspaceId}';
      CREATE VIRTUAL TABLE "${ftsTable}" USING fts5(
        title, caption, series_names, axis_labels, headers, cells, summary, page_context, text,
        content='${viewName}',
        content_rowid='seq_id',
        tokenize='unicode61'
      );
    `)
    db.prepare("INSERT INTO search_meta (singleton, corpus_id, created_at) VALUES (1, ?, ?)").run(
      params.corpusId,
      now,
    )
    db.prepare(
      "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, created_at) VALUES (1, ?, ?, ?, ?, ?)",
    ).run(`cs-${params.corpusId}-g1`, params.corpusId, params.dims, params.modelFingerprint, now)
    db.prepare(
      "INSERT INTO search_fts_registry (generation, workspace_id, table_name, view_name) VALUES (1, ?, ?, ?)",
    ).run(params.workspaceId, ftsTable, viewName)

    const insDoc = db.prepare(
      `INSERT INTO search_doc (
         generation, doc_id, workspace_id, corpus_id, document_id, document_version_id, item_id,
         kind, title, text
       ) VALUES (1, ?, ?, ?, ?, ?, ?, 'table', ?, ?)`,
    )
    const insFts = db.prepare(
      `INSERT INTO "${ftsTable}" (
         rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text
       ) VALUES (?, ?, '', '', '', '', '', '', '', ?)`,
    )
    for (const item of params.items) {
      const info = insDoc.run(
        item.id,
        params.workspaceId,
        params.corpusId,
        params.docId,
        params.dvId,
        item.itemId,
        item.title,
        item.searchText,
      )
      insFts.run(info.lastInsertRowid, item.title, item.searchText)
    }
  } finally {
    db.close()
  }
  return { ftsTable }
}

const SYNTHETIC_ITEMS: readonly SyntheticItemSeed[] = [
  {
    id: "itv_01J000000000000000000010D1",
    itemId: "itm_01J000000000000000000010D1",
    title: "Plain Count 12",
    searchText: "metric alpha plain 12 units and 1.2bn volume",
  },
  {
    id: "itv_01J000000000000000000010D2",
    itemId: "itm_01J000000000000000000010D2",
    title: "Margin Rate 12%",
    searchText: "metric alpha margin rate 12% target",
  },
  {
    id: "itv_01J000000000000000000010D3",
    itemId: "itm_01J000000000000000000010D3",
    title: "Negative Adjustment (12)",
    searchText: "metric alpha negative adjustment (12) million",
  },
  {
    id: "itv_01J000000000000000000010D4",
    itemId: "itm_01J000000000000000000010D4",
    title: "Dollar Revenue $1.2bn",
    searchText: "metric alpha revenue $1.2bn and €50m and £25bn and ¥500",
  },
]

async function setupLegacyDataRoot(opts: {
  readonly prefix: string
  readonly seed: number
  readonly batchSize?: string
  readonly requestId: string
}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  const clock = { now: () => new Date("2026-12-27T06:00:00.000Z") }
  const idGen = createIdGen(clock, seededEntropy(opts.seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const { docId, dvId } = seedCatalogItems({
    dbPath: path.join(tmp, "catalog.db"),
    workspaceId: prep.defaultWorkspaceId,
    userId: prep.localUserId,
    items: SYNTHETIC_ITEMS,
  })
  const indexDbPath = path.join(tmp, "index", "index.db")
  const env = opts.batchSize ? { CS_DATA_ROOT: tmp, CS_INDEX_BATCH_SIZE: opts.batchSize } : { CS_DATA_ROOT: tmp }
  const config = loadConfig(env).config
  const probeContainer = compose(config, { clock, idGen, role: "worker" })
  const expectedDims = probeContainer.searchIndex.info.dims
  const expectedFp = probeContainer.searchIndex.info.modelFingerprint
  await probeContainer.close()

  const { ftsTable: gen1Fts } = seedLegacyUnicode61IndexDb({
    indexDbPath,
    corpusId: prep.corpus.corpusId,
    workspaceId: prep.defaultWorkspaceId,
    docId,
    dvId,
    modelFingerprint: expectedFp,
    dims: expectedDims,
    items: SYNTHETIC_ITEMS,
  })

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
  return { tmp, clock, idGen, prep, indexDbPath, config, gen1Fts, scope, principal }
}

describe("G6b tokenizer switch and AC-40 generation rebuild", () => {
  it("detects an old-tokenizer generation, rebuilds into a new generation via reconcile without altering gen 1 in place, and matches symbol-bearing number queries", async () => {
    const { tmp, clock, idGen, prep, indexDbPath, config, gen1Fts, scope, principal } =
      await setupLegacyDataRoot({
        prefix: "exhibit-w10d-rec-",
        seed: 104,
        requestId: "req-w10d-reconcile",
      })

    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const activeBefore = container.searchIndex
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      expect(indexSvc).toBeDefined()
      expect(searchSvc).toBeDefined()
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      // 1. Mismatch detected before rebuild, and ensure() does NOT alter live gen 1 FTS table in place
      const checkBefore = await activeBefore.needsRebuild?.()
      expect(checkBefore).toEqual({
        required: true,
        reason: "tokenizer_mismatch",
        currentTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })
      await activeBefore.ensure()
      const idxCheckDb = new BetterSqlite3(indexDbPath, { readonly: true })
      try {
        const gen1Sql = (
          idxCheckDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(gen1Fts) as {
            readonly sql: string
          }
        ).sql
        expect(extractFts5TokenizerFromSql(gen1Sql)).toBe(LEGACY_FTS_TOKENIZER.tokenizer)
      } finally {
        idxCheckDb.close()
      }

      // Under old unicode61 gen 1, "12%" strips '%' and matches all three '12' docs
      const beforePct = await searchSvc.search(principal, { q: "12%", mode: "keyword", limit: 10 }, { requestId: "r-before" })
      expect(beforePct.data.length).toBe(3)

      // 2. reconcile() detects tokenizer mismatch and triggers AC-40 rebuild into generation 2
      const recRes = await indexSvc.reconcile(scope)
      expect(recRes.rebuilt).toBe(true)
      expect(recRes.newGeneration).toBe(2)
      expect(recRes.droppedGeneration).toBe(1)
      expect(recRes.added).toBe(4)

      // 3. Gen 1 dropped; gen 2 active with shipped tokenizer in both DDL and search_generation_meta
      const gen2Fts = ftsTableNameForWorkspace(prep.corpus.corpusId, prep.defaultWorkspaceId, 2)
      const idxAfterDb = new BetterSqlite3(indexDbPath, { readonly: true })
      try {
        expect(
          idxAfterDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(gen1Fts),
        ).toBeUndefined()
        const gen2Sql = (
          idxAfterDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(gen2Fts) as {
            readonly sql: string
          }
        ).sql
        expect(extractFts5TokenizerFromSql(gen2Sql)).toBe(SHIPPED_FTS_TOKENIZER.tokenizer)
        const genMeta = idxAfterDb
          .prepare("SELECT generation, tokenizer FROM search_generation_meta ORDER BY generation ASC")
          .all() as { readonly generation: number; readonly tokenizer: string }[]
        expect(genMeta).toEqual([{ generation: 2, tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer }])
      } finally {
        idxAfterDb.close()
      }

      const sqlite = container.catalog as SqliteCatalogStore
      const catalogGens = sqlite.writer.readOnly(
        (db) =>
          db
            .prepare("select generation, state from index_generation where workspace_id = ? order by generation asc")
            .all(prep.defaultWorkspaceId) as { readonly generation: number; readonly state: string }[],
      )
      expect(catalogGens).toEqual([
        { generation: 1, state: "retired" },
        { generation: 2, state: "active" },
      ])

      // 4. Subsequent reconcile does NOT rebuild again
      const recAgain = await indexSvc.reconcile(scope)
      expect(recAgain.rebuilt).toBeUndefined()
      expect(recAgain.added).toBe(0)
      expect(recAgain.deleted).toBe(0)

      // 5. Query pipeline (normalize -> ftsQuery -> FTS5) matches symbol-bearing numbers distinctly
      const pctRes = await searchSvc.search(principal, { q: "12%", mode: "keyword", limit: 10 }, { requestId: "r-pct" })
      expect(pctRes.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[1].id])

      const parenRes = await searchSvc.search(principal, { q: "(12)", mode: "keyword", limit: 10 }, { requestId: "r-paren" })
      expect(parenRes.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[2].id])

      const usdRes = await searchSvc.search(principal, { q: "$1.2bn", mode: "keyword", limit: 10 }, { requestId: "r-usd" })
      expect(usdRes.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[3].id])

      const plainRes = await searchSvc.search(principal, { q: "12", mode: "keyword", limit: 10 }, { requestId: "r-plain" })
      expect(plainRes.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[0].id])

      const fxRes = await searchSvc.search(principal, { q: "€50m £25bn ¥500", mode: "keyword", limit: 10 }, { requestId: "r-fx" })
      expect(fxRes.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[3].id])
    } finally {
      await container.close()
    }

    // 6. Re-opening the data root picks generation 2 cleanly with no rebuild needed
    const reopened = compose(config, { clock, idGen, role: "web" })
    try {
      const checkReopened = await reopened.searchIndex.needsRebuild?.()
      expect(checkReopened?.required).toBe(false)
      expect(reopened.searchIndex.info.generation).toBe(2)
    } finally {
      await reopened.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-40: during a tokenizer rebuild queries keep hitting the old active generation and switch to the new tokenizer only after completion", async () => {
    const { tmp, clock, idGen, config, scope, principal } = await setupLegacyDataRoot({
      prefix: "exhibit-w10d-ac40-",
      seed: 105,
      batchSize: "2",
      requestId: "req-w10d-mid",
    })

    const container = compose(config, { clock, idGen, role: "worker" })

    try {
      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      const midCounts: number[] = []
      const rebuilt = await indexSvc.rebuildGeneration(scope, {
        onBatchBuilt: async () => {
          // While gen 2 is building, queries still hit old gen 1 (unicode61 -> 3 hits for "12%")
          const mid = await searchSvc.search(principal, { q: "12%", mode: "keyword", limit: 10 }, { requestId: "r-mid" })
          midCounts.push(mid.data.length)
        },
      })

      expect(midCounts.length).toBeGreaterThanOrEqual(1)
      expect(midCounts.every((n) => n === 3)).toBe(true)
      expect(rebuilt.newGeneration).toBe(2)
      expect(rebuilt.droppedGeneration).toBe(1)

      // After switch, queries hit gen 2 (unicode61_number_symbols -> 1 hit for "12%")
      const after = await searchSvc.search(principal, { q: "12%", mode: "keyword", limit: 10 }, { requestId: "r-after" })
      expect(after.data.map((h) => h.itemVersionId)).toEqual([SYNTHETIC_ITEMS[1].id])
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
