import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { checkGenerationNeedsRebuild } from "../../../core/adapters/search-sqlite/ops"
import { writeVectorRowInTx } from "../../../core/adapters/search-sqlite/ops-io"
import { ensureBaseIndexSchema, ensureVecTable } from "../../../core/adapters/search-sqlite/schema"
import { executeVectorQueryOnDb } from "../../../core/adapters/search-sqlite/vector-worker"
import { quantizeInt8 } from "../../../core/adapters/search-sqlite/vector-quantize"
import { exactTopK, generateSyntheticDataset } from "../../../bench/vector/data"
import type { Id } from "../../../core/domain/ids"
import { SHIPPED_FTS_TOKENIZER } from "../../../core/domain/search/tokenizer"

const DIMS = 32
const WS = "ws_one"
const dataset = generateSyntheticDataset({ n: 3000, dims: DIMS, queries: 12, seed: 11 })
const records = dataset.records.map((r) => ({ ...r, workspaceId: WS }))

function openDb(): BetterSqlite3.Database {
  const db = new BetterSqlite3(":memory:")
  sqliteVec.load(db)
  ensureBaseIndexSchema(db)
  return db
}

function ask(db: BetterSqlite3.Database, vector: Float32Array, extra: { limit?: number; offset?: number; kinds?: ("chart" | "table")[] } = {}) {
  return executeVectorQueryOnDb(db, {
    generation: 1,
    vector,
    filter: { workspaceId: WS, ...(extra.kinds ? { kinds: extra.kinds } : {}) },
    limit: extra.limit ?? 10,
    offset: extra.offset ?? 0,
  })
}

describe("vector query with int8 prefilter and exact rescoring", () => {
  let db: BetterSqlite3.Database
  beforeAll(() => {
    db = openDb()
    ensureVecTable(db, 1, DIMS)
    db.transaction(() => {
      for (const r of records) writeVectorRowInTx(db, "vec_g1", { docId: r.id as Id<"itv">, workspaceId: WS, kind: r.kind ?? "chart", vector: r.vector })
    })()
  })
  afterAll(() => { db.close() })

  it("returns the exact cosine top-k ids, order and scores, including paged and kind-filtered queries", () => {
    for (const q of dataset.queries) {
      const exact = exactTopK({ records, query: q, k: 20 })
      const page1 = ask(db, q, { limit: 10 })
      const page2 = ask(db, q, { limit: 10, offset: 10 })
      expect([...page1.candidates, ...page2.candidates].map((c) => c.docId)).toEqual(exact)
      expect(page1.hasMore).toBe(true)
      const first = page1.candidates[0]
      const ref = records.find((r) => r.id === first.docId)
      const cos = ref ? ref.vector.reduce((s, x, i) => s + x * q[i], 0) : Number.NaN
      expect(first.score).toBeCloseTo(cos, 5)
      const tables = ask(db, q, { kinds: ["table"] })
      expect(tables.candidates.map((c) => c.docId)).toEqual(exactTopK({ records, query: q, k: 10, filter: { kind: "table" } }))
    }
  })

  it("creates the vec table with 256-row chunks so rescoring point reads skip short overflow chains", () => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_g1'").get() as { readonly sql: string }
    expect(row.sql).toMatch(/chunk_size\s*=\s*256\b/)
  })

  it("takes its candidate set from the int8 column, so a doc whose int8 row is far from the query is not returned", () => {
    const q = dataset.queries[0]
    const decoyId = "itv_DECOY"
    const insert = (): void => {
      db.prepare('INSERT INTO "vec_g1"(doc_id, workspace_id, kind, embedding, embedding_q) VALUES (?, ?, ?, ?, vec_int8(?))')
        .run(decoyId, WS, "chart", q, quantizeInt8(q.map((x) => -x)))
    }
    insert()
    try {
      expect(ask(db, q).candidates.map((c) => c.docId)).not.toContain(decoyId)
    } finally {
      db.prepare('DELETE FROM "vec_g1" WHERE doc_id = ?').run(decoyId)
    }
  })
})

describe("legacy vec table without embedding_q", () => {
  it("still answers exactly and is flagged vec_layout_mismatch so reconcile rebuilds it", () => {
    const db = openDb()
    try {
      db.exec(`CREATE VIRTUAL TABLE "vec_g1" USING vec0(doc_id TEXT PRIMARY KEY, workspace_id TEXT PARTITION KEY, kind TEXT, embedding FLOAT[${String(DIMS)}] distance_metric=cosine)`)
      const ins = db.prepare('INSERT INTO "vec_g1"(doc_id, workspace_id, kind, embedding) VALUES (?, ?, ?, ?)')
      db.transaction(() => { for (const r of records) ins.run(r.id, WS, r.kind ?? "chart", r.vector) })()
      const q = dataset.queries[1]
      expect(ask(db, q).candidates.map((c) => c.docId)).toEqual(exactTopK({ records, query: q, k: 10 }))

      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (1, 'ns1', 'cor_1', ?, 'fp:32', ?, '2026-12-27T00:00:00Z')",
      ).run(DIMS, SHIPPED_FTS_TOKENIZER.tokenizer)
      expect(
        checkGenerationNeedsRebuild(db, 1, { tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer, dims: DIMS, modelFingerprint: "fp:32" }),
      ).toMatchObject({ required: true, reason: "vec_layout_mismatch" })
    } finally {
      db.close()
    }
  })
})
