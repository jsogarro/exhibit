import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import {
  ensureVecTable,
  ftsTableNameForWorkspace,
  ftsViewNameForWorkspace,
  vecTableNameForGeneration,
} from "../../../core/adapters/search-sqlite/schema"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { LEGACY_FIELD_RECIPE, SHIPPED_FIELD_RECIPE } from "../../../core/domain/search/field-recipe"
import {
  formatFts5TokenizeClause,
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

async function putTextBlob(params: {
  readonly container: ReturnType<typeof compose>
  readonly scope: WorkspaceScope
  readonly text: string
}): Promise<string> {
  const lease = await params.container.leases.acquire("blobs", "test-w10f", 60_000)
  if (!lease) throw new Error("failed to acquire blobs lease")
  try {
    const ref = await params.container.blobs.put(
      params.scope,
      lease,
      new TextEncoder().encode(params.text),
      { mime: "text/plain", maxBytes: 1024 * 1024 },
    )
    return ref.sha256
  } finally {
    await params.container.leases.release("blobs", "test-w10f", lease.epoch)
  }
}

async function seedLegacyV1DataRoot(opts: {
  readonly prefix: string
  readonly seed: number
  readonly dims?: number
  readonly modelFingerprint?: string
  readonly createVecTable?: boolean
}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), opts.prefix))
  const clock = { now: () => new Date("2026-12-27T09:40:00.000Z") }
  const idGen = createIdGen(clock, seededEntropy(opts.seed))
  const prep = await prepareDataRoot(tmp, { clock, idGen })
  const ws = prep.defaultWorkspaceId
  const config = loadConfig({ CS_DATA_ROOT: tmp, CS_INDEX_BATCH_SIZE: "2" }).config
  const probe = compose(config, { clock, idGen, role: "worker" })
  const shippedDims = probe.searchIndex.info.dims
  const shippedFp = probe.searchIndex.info.modelFingerprint
  await probe.close()

  const gen1Dims = opts.dims ?? shippedDims
  const gen1Fp = opts.modelFingerprint ?? shippedFp
  const now = "2026-12-27T09:00:00.000Z"
  const srcId = idGen.next("src")
  const docId = idGen.next("doc")
  const dvId = idGen.next("dv")
  const itmId = idGen.next("itm")
  const itvId = idGen.next("itv")
  const pdfSha = "d".repeat(64)

  const catDb = new BetterSqlite3(path.join(tmp, "catalog.db"))
  try {
    catDb.transaction(() => {
      catDb.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k-d', ?)").run(ws, pdfSha, now)
      catDb.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)").run(ws, srcId, prep.localUserId, now)
      catDb.prepare("insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'northwind-outlook-2024-06.pdf', null, ?, ?)").run(ws, docId, srcId, prep.localUserId, now)
      catDb.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)").run(ws, dvId, docId, pdfSha, prep.localUserId, now, now)
      catDb.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, ws, docId)
      catDb.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws, dvId)
      catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ws, itmId, docId, now)
      catDb
        .prepare(
          `insert into item_version (
             workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
             title, title_printed, summary, search_text, extraction_method, status, created_at
           ) values (?, ?, ?, ?, 1, 0, 'table', 'Inflation Outlook (Percent)', 1, '', 'inflation outlook 3.4', 'stage1-vlm', 'live', ?)`,
        )
        .run(ws, itvId, itmId, dvId, now)
    })()
  } finally {
    catDb.close()
  }

  // Seed a realistic pre-10f index.db: shipped tokenizer, 9-column v1 FTS5 schema (no doc_metadata, no field_recipe column)
  const indexDbPath = path.join(tmp, "index", "index.db")
  rmSync(path.dirname(indexDbPath), { recursive: true, force: true })
  mkdirSync(path.dirname(indexDbPath), { recursive: true })
  const gen1Fts = ftsTableNameForWorkspace(prep.corpus.corpusId, ws, 1)
  const gen1View = ftsViewNameForWorkspace(prep.corpus.corpusId, ws, 1)
  const idxSeed = new BetterSqlite3(indexDbPath)
  try {
    if (opts.createVecTable) sqliteVec.load(idxSeed)
    const tokenizeClause = formatFts5TokenizeClause(SHIPPED_FTS_TOKENIZER.tokenizer)
    idxSeed.exec(`
      CREATE TABLE search_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), corpus_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE search_generation_meta (
        generation INTEGER PRIMARY KEY, namespace TEXT NOT NULL, corpus_id TEXT NOT NULL,
        dims INTEGER NOT NULL, model_fingerprint TEXT NOT NULL, tokenizer TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE search_doc (
        seq_id INTEGER PRIMARY KEY AUTOINCREMENT, generation INTEGER NOT NULL, doc_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL, corpus_id TEXT NOT NULL, document_id TEXT NOT NULL,
        document_version_id TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL,
        series_id TEXT, edition_period TEXT, publisher_id TEXT,
        title TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', series_names TEXT NOT NULL DEFAULT '',
        axis_labels TEXT NOT NULL DEFAULT '', headers TEXT NOT NULL DEFAULT '', cells TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '', page_context TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
        has_vector INTEGER NOT NULL DEFAULT 0, UNIQUE (generation, doc_id)
      );
      CREATE INDEX search_doc_ws_gen ON search_doc (generation, workspace_id, doc_id);
      CREATE TABLE search_fts_registry (generation INTEGER NOT NULL, workspace_id TEXT NOT NULL, table_name TEXT NOT NULL, view_name TEXT NOT NULL, PRIMARY KEY (generation, workspace_id));
      CREATE VIEW "${gen1View}" AS
        SELECT seq_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text
        FROM search_doc WHERE generation = 1 AND workspace_id = '${ws}';
      CREATE VIRTUAL TABLE "${gen1Fts}" USING fts5(
        title, caption, series_names, axis_labels, headers, cells, summary, page_context, text,
        content='${gen1View}', content_rowid='seq_id', ${tokenizeClause}
      );
    `)
    if (opts.createVecTable) ensureVecTable(idxSeed, 1, gen1Dims)
    idxSeed.prepare("INSERT INTO search_meta (singleton, corpus_id, created_at) VALUES (1, ?, ?)").run(prep.corpus.corpusId, now)
    idxSeed
      .prepare("INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)")
      .run(`cs-${prep.corpus.corpusId}-g1`, prep.corpus.corpusId, gen1Dims, gen1Fp, SHIPPED_FTS_TOKENIZER.tokenizer, now)
    idxSeed
      .prepare("INSERT INTO search_fts_registry (generation, workspace_id, table_name, view_name) VALUES (1, ?, ?, ?)")
      .run(ws, gen1Fts, gen1View)
    const info = idxSeed
      .prepare(
        "INSERT INTO search_doc (generation, doc_id, workspace_id, corpus_id, document_id, document_version_id, item_id, kind, title, text) VALUES (1, ?, ?, ?, ?, ?, ?, 'table', 'Inflation Outlook (Percent)', 'inflation outlook 3.4')",
      )
      .run(itvId, ws, prep.corpus.corpusId, docId, dvId, itmId)
    idxSeed
      .prepare(`INSERT INTO "${gen1Fts}" (rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, text) VALUES (?, 'Inflation Outlook (Percent)', '', '', '', '', '', '', '', 'inflation outlook 3.4')`)
      .run(info.lastInsertRowid)
  } finally {
    idxSeed.close()
  }

  return {
    tmp,
    clock,
    idGen,
    prep,
    ws,
    config,
    indexDbPath,
    itvId,
    shippedDims,
    shippedFp,
    scope: {
      workspaceId: ws,
      actor: { kind: "user" as const, userId: prep.localUserId },
      requestId: "req-w10f-rebuild",
    },
    principal: {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: ws,
      role: "owner" as const,
      via: "local" as const,
    },
  }
}

describe("wave 10f: document metadata indexing, percent matching, and field-recipe rebuild", () => {
  it("indexes catalog publisher/series/edition metadata and filename fallback into doc_metadata ranked below title", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-w10f-meta-"))
    const clock = { now: () => new Date("2026-12-27T09:30:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(1061))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const ws = prep.defaultWorkspaceId
    const scope: WorkspaceScope = {
      workspaceId: ws,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-w10f-meta",
    }
    const principal = {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: ws,
      role: "owner" as const,
      via: "local" as const,
    }

    try {
      const now = clock.now().toISOString()
      const srcId = idGen.next("src")
      const pubId = idGen.next("pub")
      const pserId = idGen.next("pser")
      const ednId = idGen.next("edn")
      const docStructured = idGen.next("doc")
      const dvStructured = idGen.next("dv")
      const docFallback = idGen.next("doc")
      const dvFallback = idGen.next("dv")
      const itmStructured = idGen.next("itm")
      const itvStructured = idGen.next("itv")
      const itmFallback = idGen.next("itm")
      const itvFallback = idGen.next("itv")
      const itmTitleMatch = idGen.next("itm")
      const itvTitleMatch = idGen.next("itv")
      const pdfA = "a".repeat(64)
      const pdfB = "b".repeat(64)

      const catDb = new BetterSqlite3(path.join(tmp, "catalog.db"))
      try {
        catDb.transaction(() => {
          catDb
            .prepare(
              "insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k-a', ?), (?, ?, 1, 'application/pdf', 'k-b', ?)",
            )
            .run(ws, pdfA, now, ws, pdfB, now)
          catDb
            .prepare(
              "insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)",
            )
            .run(ws, srcId, prep.localUserId, now)
          catDb
            .prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Northwind Institute', 'northwind-institute')")
            .run(ws, pubId)
          catDb
            .prepare(
              "insert into publication_series (workspace_id, id, publisher_id, name, slug, cadence) values (?, ?, ?, 'Macro Stability Outlook', 'macro-stability-outlook', 'semiannual')",
            )
            .run(ws, pserId, pubId)
          catDb
            .prepare(
              "insert into edition (workspace_id, id, series_id, label, period_date) values (?, ?, ?, 'Spring 2025', '2025-05-01')",
            )
            .run(ws, ednId, pserId)

          // Doc A: catalog has publisher, series, edition
          catDb
            .prepare(
              "insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, created_by, created_at) values (?, ?, ?, 'opaque-upload-42.pdf', null, ?, ?, ?, ?, ?)",
            )
            .run(ws, docStructured, srcId, pubId, pserId, ednId, prep.localUserId, now)
          catDb
            .prepare(
              "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 1, ?, ?, ?)",
            )
            .run(ws, dvStructured, docStructured, pdfA, prep.localUserId, now, now)
          catDb.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvStructured, ws, docStructured)
          catDb.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws, dvStructured)

          // Doc B: catalog has NO publisher/series/edition -> filename fallback + month + alias expansion
          catDb
            .prepare(
              "insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'acme-gep-2019-06.pdf', null, ?, ?)",
            )
            .run(ws, docFallback, srcId, prep.localUserId, now)
          catDb
            .prepare(
              "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 1, 'published', 2, ?, ?, ?)",
            )
            .run(ws, dvFallback, docFallback, pdfB, prep.localUserId, now, now)
          catDb.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvFallback, ws, docFallback)
          catDb.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(ws, dvFallback)

          const insItem = catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)")
          insItem.run(ws, itmStructured, docStructured, now)
          insItem.run(ws, itmFallback, docFallback, now)
          insItem.run(ws, itmTitleMatch, docFallback, now)

          const insItv = catDb.prepare(
            `insert into item_version (
               workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
               title, title_printed, summary, search_text, extraction_method, status, created_at
             ) values (?, ?, ?, ?, 1, ?, 'table', ?, 1, '', ?, 'stage1-vlm', 'live', ?)`,
          )
          insItv.run(ws, itvStructured, itmStructured, dvStructured, 0, "Regional Credit Exposure", "regional credit exposure 77,400", now)
          insItv.run(ws, itvFallback, itmFallback, dvFallback, 0, "Output Growth Summary", "output growth summary", now)
          insItv.run(ws, itvTitleMatch, itmTitleMatch, dvFallback, 1, "Northwind Institute Benchmark", "northwind institute benchmark", now)
        })()
      } finally {
        catDb.close()
      }

      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      await indexSvc.indexKeywordForVersion(scope, dvStructured)
      await indexSvc.indexKeywordForVersion(scope, dvFallback)

      // Structured metadata query matches via doc_metadata AND does NOT match opaque filename
      const structuredHit = await searchSvc.search(
        principal,
        { q: "Northwind Macro Stability May 2025 77,400", mode: "keyword", limit: 5 },
        { requestId: "r-struct" },
      )
      expect(structuredHit.data[0]?.itemVersionId).toBe(itvStructured)

      const opaqueMiss = await searchSvc.search(
        principal,
        { q: "opaque", mode: "keyword", limit: 5 },
        { requestId: "r-opaque" },
      )
      expect(opaqueMiss.data).toHaveLength(0)

      // Filename fallback matches cleaned filename + month expansion ("june") + shipped alias ("Global Economic Prospects")
      const fallbackHit = await searchSvc.search(
        principal,
        { q: "acme Global Economic Prospects June 2019 Output Growth", mode: "keyword", limit: 5 },
        { requestId: "r-fallback" },
      )
      expect(fallbackHit.data[0]?.itemVersionId).toBe(itvFallback)

      // BM25 weight check: title match ("Northwind Institute") outranks doc_metadata match ("Northwind Institute")
      const weightRes = await searchSvc.search(
        principal,
        { q: "Northwind Institute", mode: "keyword", limit: 5 },
        { requestId: "r-weight" },
      )
      expect(weightRes.data.map((d) => d.itemVersionId)).toEqual([itvTitleMatch, itvStructured])
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("matches N% queries against bare numbers in percent-cued tables and charts while preserving plain number matches", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-w10f-pct-"))
    const clock = { now: () => new Date("2026-12-27T09:35:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(1062))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const container = compose(loadConfig({ CS_DATA_ROOT: tmp }).config, { clock, idGen, role: "worker" })
    const ws = prep.defaultWorkspaceId
    const scope: WorkspaceScope = {
      workspaceId: ws,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req-w10f-pct",
    }
    const principal = {
      kind: "user" as const,
      userId: prep.localUserId,
      workspaceId: ws,
      role: "owner" as const,
      via: "local" as const,
    }

    try {
      const page1Text = [
        "TABLE 1.1 Real Output",
        "(Percent change from previous year)",
        "Region      2018    2019f",
        "World        3.0      2.6",
        "RegionA     -0.5     -1.0",
        "RegionB     -2.0     -4.5",
      ].join("\n")
      const textSha1 = await putTextBlob({ container, scope, text: page1Text })

      const page2Text = [
        "TABLE 2.1 Commodity Levels",
        "(Dollars per barrel)",
        "Item        2018    2019f",
        "Crude       64.0     66.0",
        "Index        2.6      4.5",
      ].join("\n")
      const textSha2 = await putTextBlob({ container, scope, text: page2Text })

      const now = clock.now().toISOString()
      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itmPctTable = idGen.next("itm")
      const itvPctTable = idGen.next("itv")
      const itmPctChart = idGen.next("itm")
      const itvPctChart = idGen.next("itv")
      const itmDollarTable = idGen.next("itm")
      const itvDollarTable = idGen.next("itv")
      const pdfSha = "c".repeat(64)

      const catDb = new BetterSqlite3(path.join(tmp, "catalog.db"))
      try {
        catDb.transaction(() => {
          catDb
            .prepare(
              "insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1, 'application/pdf', 'k-c', ?)",
            )
            .run(ws, pdfSha, now)
          catDb
            .prepare(
              "insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', 'active', ?, ?)",
            )
            .run(ws, srcId, prep.localUserId, now)
          catDb
            .prepare(
              "insert into document (workspace_id, id, source_id, locator, title, created_by, created_at) values (?, ?, ?, 'northwind-gep-2019-06.pdf', null, ?, ?)",
            )
            .run(ws, docId, srcId, prep.localUserId, now)
          catDb
            .prepare(
              "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at) values (?, ?, ?, 1, ?, 1, 2, 'published', 1, ?, ?, ?)",
            )
            .run(ws, dvId, docId, pdfSha, prep.localUserId, now, now)
          catDb.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, ws, docId)
          catDb
            .prepare(
              "insert into page (workspace_id, document_version_id, page_no, has_text, text_sha256, status) values (?, ?, 1, 1, ?, 'ok'), (?, ?, 2, 1, ?, 'ok')",
            )
            .run(ws, dvId, textSha1, ws, dvId, textSha2)

          catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ws, itmPctTable, docId, now)
          catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(ws, itmPctChart, docId, now)
          catDb.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)").run(ws, itmDollarTable, docId, now)

          const insItv = catDb.prepare(
            `insert into item_version (
               workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
               title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, search_text,
               extraction_method, status, created_at
             ) values (?, ?, ?, ?, ?, ?, ?, ?, 1, '', ?, ?, ?, ?, ?, 'stage1-vlm', 'live', ?)`,
          )
          insItv.run(ws, itvPctTable, itmPctTable, dvId, 1, 0, "table", "TABLE 1.1 Real Output (Percent change from previous year)", 0.05, 0.05, 0.9, 0.9, "real output growth", now)
          insItv.run(ws, itvPctChart, itmPctChart, dvId, 2, 0, "chart", "Policy Rate Trajectory", 0.05, 0.05, 0.9, 0.2, "policy rate trajectory 7.25", now)
          insItv.run(ws, itvDollarTable, itmDollarTable, dvId, 2, 1, "table", "TABLE 2.1 Commodity Levels", 0.05, 0.05, 0.9, 0.9, "commodity levels 66.0", now)

          // Axis with unit 'Percent' on chart (requires parent chart row)
          catDb
            .prepare(
              "insert into chart (workspace_id, item_version_id, chart_type, extraction_method) values (?, ?, 'line', 'vlm')",
            )
            .run(ws, itvPctChart)
          catDb
            .prepare(
              "insert into chart_axis (workspace_id, item_version_id, axis_id, role, label, unit, scale) values (?, ?, 'y1', 'y_left', 'Annual rate', 'Percent', 'linear')",
            )
            .run(ws, itvPctChart)
        })()
      } finally {
        catDb.close()
      }

      const indexSvc = container.services.index
      const searchSvc = container.services.search
      if (!indexSvc || !searchSvc) throw new Error("missing services")

      await indexSvc.indexKeywordForVersion(scope, dvId)

      // Query combining doc_metadata + N% ranks the percent table #1 via AND
      const pctHit = await searchSvc.search(
        principal,
        { q: "northwind June 2019 2.6% -1.0% -4.5%", mode: "keyword", limit: 5 },
        { requestId: "r-pct-table" },
      )
      expect(pctHit.data[0]?.itemVersionId).toBe(itvPctTable)

      // Single-token N% query matches ONLY the percent table (NOT the dollar table printing bare 2.6)
      const pctOnly = await searchSvc.search(
        principal,
        { q: "2.6%", mode: "keyword", limit: 5 },
        { requestId: "r-pct-only" },
      )
      expect(pctOnly.data.map((d) => d.itemVersionId)).toEqual([itvPctTable])

      // Original bare number tokens remain searchable on both tables
      const bareHit = await searchSvc.search(
        principal,
        { q: "2.6", mode: "keyword", limit: 5 },
        { requestId: "r-bare" },
      )
      expect(bareHit.data.map((d) => d.itemVersionId)).toContain(itvPctTable)
      expect(bareHit.data.map((d) => d.itemVersionId)).toContain(itvDollarTable)

      // Chart with 'Percent' axis unit matches 7.25%
      const chartPctHit = await searchSvc.search(
        principal,
        { q: "Policy Rate 7.25%", mode: "keyword", limit: 5 },
        { requestId: "r-chart-pct" },
      )
      expect(chartPctHit.data.map((d) => d.itemVersionId)).toEqual([itvPctChart])

      // Dollar table printing bare 66.0 must NOT match 66.0%
      const dollarPctMiss = await searchSvc.search(
        principal,
        { q: "66.0%", mode: "keyword", limit: 5 },
        { requestId: "r-dollar-miss" },
      )
      expect(dollarPctMiss.data).toHaveLength(0)
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("detects pre-10f field_recipe mismatch on an existing shipped-tokenizer root and rebuilds into a new generation via reconcile (AC-40)", async () => {
    const { tmp, clock, idGen, config, indexDbPath, itvId, scope, principal } = await seedLegacyV1DataRoot({
      prefix: "exhibit-w10f-rebuild-",
      seed: 1063,
    })

    const container = compose(config, { clock, idGen, role: "worker" })
    try {
      const checkBefore = await container.searchIndex.needsRebuild?.()
      expect(checkBefore).toEqual({
        required: true,
        reason: "field_recipe_mismatch",
        currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        currentFieldRecipe: LEGACY_FIELD_RECIPE,
        expectedFieldRecipe: SHIPPED_FIELD_RECIPE,
      })

      // Live gen 1 still serves queries cleanly before rebuild (9-column BM25)
      const beforeSearch = await container.services.search?.search(
        principal,
        { q: "Inflation 3.4", mode: "keyword", limit: 5 },
        { requestId: "r-pre-rebuild" },
      )
      expect(beforeSearch?.data.map((d) => d.itemVersionId)).toEqual([itvId])

      const rec = await container.services.index?.reconcile(scope)
      expect(rec?.rebuilt).toBe(true)
      expect(rec?.newGeneration).toBe(2)
      expect(rec?.droppedGeneration).toBe(1)

      // Subsequent reconcile does not rebuild again
      const rec2 = await container.services.index?.reconcile(scope)
      expect(rec2?.rebuilt).toBeUndefined()

      // After rebuild, both doc_metadata ("northwind june 2024") and percent token ("3.4%") match
      const afterSearch = await container.services.search?.search(
        principal,
        { q: "northwind June 2024 3.4%", mode: "keyword", limit: 5 },
        { requestId: "r-post-rebuild" },
      )
      expect(afterSearch?.data.map((d) => d.itemVersionId)).toEqual([itvId])

      // Verify gen 2 records SHIPPED_FIELD_RECIPE
      const checkDb = new BetterSqlite3(indexDbPath, { readonly: true })
      try {
        const meta = checkDb.prepare("SELECT generation, field_recipe FROM search_generation_meta").all() as {
          readonly generation: number
          readonly field_recipe: string
        }[]
        expect(meta).toEqual([{ generation: 2, field_recipe: SHIPPED_FIELD_RECIPE }])
      } finally {
        checkDb.close()
      }
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("rebuilds a generation differing in both dims (1536) and field_recipe (v1) once into generation 2 with both shipped dims (256) and field_recipe (v2)", async () => {
    const { tmp, clock, idGen, prep, ws, config, indexDbPath, itvId, shippedDims, shippedFp, scope, principal } =
      await seedLegacyV1DataRoot({
        prefix: "exhibit-w10f-10e-both-",
        seed: 1064,
        dims: 1536,
        modelFingerprint: "openai/text-embedding-3-small:1536",
        createVecTable: true,
      })

    const container = compose(config, { clock, idGen, role: "worker" })
    try {
      // Active gen 1 adopts legacy 1536 dims and reports dims_mismatch ahead of field_recipe_mismatch
      expect(container.searchIndex.info.dims).toBe(1536)
      expect(await container.searchIndex.needsRebuild?.()).toEqual({
        required: true,
        reason: "dims_mismatch",
        currentDims: 1536,
        expectedDims: shippedDims,
      })

      // Live gen 1 still serves keyword search cleanly before rebuild
      const preSearch = await container.services.search?.search(
        principal,
        { q: "Inflation 3.4", mode: "keyword", limit: 5 },
        { requestId: "r-both-pre" },
      )
      expect(preSearch?.data.map((d) => d.itemVersionId)).toEqual([itvId])

      // Single reconcile rebuilds once into generation 2
      const rec1 = await container.services.index?.reconcile(scope)
      expect(rec1?.rebuilt).toBe(true)
      expect(rec1?.newGeneration).toBe(2)
      expect(rec1?.droppedGeneration).toBe(1)

      // Second reconcile is a no-op (no second rebuild for field_recipe)
      const rec2 = await container.services.index?.reconcile(scope)
      expect(rec2?.rebuilt).toBeUndefined()

      // Post-rebuild generation 2 serves both doc_metadata and percent N% tokens
      const postSearch = await container.services.search?.search(
        principal,
        { q: "northwind June 2024 3.4%", mode: "keyword", limit: 5 },
        { requestId: "r-both-post" },
      )
      expect(postSearch?.data.map((d) => d.itemVersionId)).toEqual([itvId])

      // Inspect index.db: gen 1 dropped, gen 2 has FLOAT[256], doc_metadata column, and v2 metadata
      const gen2Fts = ftsTableNameForWorkspace(prep.corpus.corpusId, ws, 2)
      const checkDb = new BetterSqlite3(indexDbPath, { readonly: true })
      try {
        expect(
          checkDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(vecTableNameForGeneration(1)),
        ).toBeUndefined()
        const vec2 = checkDb
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(vecTableNameForGeneration(2)) as { readonly sql: string } | undefined
        expect(vec2?.sql).toContain(`FLOAT[${String(shippedDims)}]`)

        const ftsCols = checkDb.pragma(`table_info("${gen2Fts}")`) as { readonly name: string }[]
        expect(ftsCols.some((c) => c.name === "doc_metadata")).toBe(true)

        const meta = checkDb
          .prepare("SELECT generation, dims, model_fingerprint, tokenizer, field_recipe FROM search_generation_meta")
          .all()
        expect(meta).toEqual([
          {
            generation: 2,
            dims: shippedDims,
            model_fingerprint: shippedFp,
            tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
            field_recipe: SHIPPED_FIELD_RECIPE,
          },
        ])
      } finally {
        checkDb.close()
      }
    } finally {
      await container.close()
    }

    // Re-opening picks gen 2 with shipped dims + field_recipe and needsRebuild = false
    const reopened = compose(config, { clock, idGen, role: "web" })
    try {
      expect(reopened.searchIndex.info.generation).toBe(2)
      expect(reopened.searchIndex.info.dims).toBe(shippedDims)
      expect(reopened.searchIndex.info.fieldRecipe).toBe(SHIPPED_FIELD_RECIPE)
      expect((await reopened.searchIndex.needsRebuild?.())?.required).toBe(false)
    } finally {
      await reopened.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
