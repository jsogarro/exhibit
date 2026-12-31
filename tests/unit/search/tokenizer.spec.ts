import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createFakeSearchBackend, createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import { checkGenerationNeedsRebuild } from "../../../core/adapters/search-sqlite/ops"
import { ensureBaseIndexSchema, ensureWorkspaceFtsTables } from "../../../core/adapters/search-sqlite/schema"
import { buildFtsFallbackQueries, ftsQuery } from "../../../core/domain/search/fts-query"
import { normalizeQuery } from "../../../core/domain/search/normalize"
import {
  extractFts5TokenizerFromSql,
  formatFts5TokenizeClause,
  LEGACY_FTS_TOKENIZER,
  SHIPPED_FTS_TOKENIZER,
} from "../../../core/domain/search/tokenizer"

describe("core/domain/search/tokenizer", () => {
  it("exports the G6b-selected shipped tokenizer and legacy baseline", () => {
    expect(SHIPPED_FTS_TOKENIZER).toEqual({
      name: "unicode61_number_symbols",
      tokenizer: "unicode61 tokenchars '%$€£¥()'",
    })
    expect(LEGACY_FTS_TOKENIZER).toEqual({
      name: "unicode61",
      tokenizer: "unicode61",
    })
  })

  it("formats and parses FTS5 tokenize clauses across single- and double-quoted SQL", () => {
    const clause = formatFts5TokenizeClause(SHIPPED_FTS_TOKENIZER.tokenizer)
    expect(clause).toBe(`tokenize="unicode61 tokenchars '%$€£¥()'"`)

    expect(
      extractFts5TokenizerFromSql(
        `CREATE VIRTUAL TABLE "doc_fts_x" USING fts5(title, content='v', ${clause})`,
      ),
    ).toBe(SHIPPED_FTS_TOKENIZER.tokenizer)

    expect(
      extractFts5TokenizerFromSql(
        `CREATE VIRTUAL TABLE "doc_fts_x" USING fts5(title, content='v', tokenize='unicode61')`,
      ),
    ).toBe("unicode61")

    expect(
      extractFts5TokenizerFromSql(
        `CREATE VIRTUAL TABLE "doc_fts_x" USING fts5(title, tokenize='unicode61 tokenchars ''%$€£¥()''')`,
      ),
    ).toBe(SHIPPED_FTS_TOKENIZER.tokenizer)

    expect(
      extractFts5TokenizerFromSql(`CREATE VIRTUAL TABLE "doc_fts_x" USING fts5(title, body)`),
    ).toBe("unicode61")

    expect(extractFts5TokenizerFromSql(`CREATE TABLE docs (id INTEGER PRIMARY KEY)`)).toBeNull()
  })

  it("preserves symbol-bearing numeric tokens through normalizeQuery and ftsQuery", () => {
    const cases = [
      { input: "12%", expectedNumber: "12%", expectedFts: '"12%"' },
      { input: "(12)", expectedNumber: "(12)", expectedFts: '"(12)"' },
      { input: "$1.2bn", expectedNumber: "$1.2bn", expectedFts: '"$1.2bn"' },
      { input: "€50m", expectedNumber: "€50m", expectedFts: '"€50m"' },
      { input: "£25bn", expectedNumber: "£25bn", expectedFts: '"£25bn"' },
      { input: "¥500", expectedNumber: "¥500", expectedFts: '"¥500"' },
      { input: "(1,234.5)", expectedNumber: "(1,234.5)", expectedFts: '"(1,234.5)"' },
    ] as const

    for (const c of cases) {
      const norm = normalizeQuery(c.input)
      expect(norm.normalized).toBe(c.input)
      expect(norm.numbers).toContain(c.expectedNumber)
      expect(ftsQuery(norm.normalized, "AND")).toBe(c.expectedFts)
    }

    const combined = normalizeQuery("CET1 12% (12) $1.2bn", {
      cet1: "Common Equity Tier 1",
    })
    expect(combined.normalized).toBe("CET1 12% (12) $1.2bn")
    expect(combined.expanded).toBe("Common Equity Tier 1 12% (12) $1.2bn")
    expect(combined.numbers).toEqual(expect.arrayContaining(["12%", "(12)", "$1.2bn"]))
    const fallback = buildFtsFallbackQueries(combined.normalized)
    expect(fallback.primary).toBe('"CET1" AND "12%" AND "(12)" AND "$1.2bn"')
    expect(fallback.fallback).toBe('"CET1" OR "12%" OR "(12)" OR "$1.2bn"')
  })

  it("reports tokenizer mismatch on FakeSearchIndex and SqliteSearchIndex generation metadata", async () => {
    const sharedState = createFakeSearchBackend()
    const legacyFake = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      tokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
      sharedState,
    })
    await legacyFake.ensure()
    expect(await legacyFake.needsRebuild?.()).toEqual({
      required: false,
      currentTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
      expectedTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
    })

    const shippedFake = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      sharedState,
    })
    expect(await shippedFake.needsRebuild?.()).toEqual({
      required: true,
      reason: "tokenizer_mismatch",
      currentTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
      expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
    })

    const memIdx = createSqliteSearchIndex({
      dbPath: ":memory:",
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      useWorkerThread: false,
    })
    try {
      expect(await memIdx.needsRebuild?.()).toEqual({
        required: false,
        currentTokenizer: null,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })
      await memIdx.ensure()
      expect(await memIdx.needsRebuild?.()).toEqual({
        required: false,
        currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })
    } finally {
      await memIdx.close()
    }
  })

  it("detects both FTS5-DDL-only and generation-meta-only tokenizer mismatches", () => {
    const db = new BetterSqlite3(":memory:")
    try {
      ensureBaseIndexSchema(db)
      // Case A: search_generation_meta claims shipped tokenizer, but live FTS5 table still uses unicode61
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (1, 'ns1', 'cor_1', 4, 'fp', ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer)
      ensureWorkspaceFtsTables(db, {
        corpusId: "cor_1",
        workspaceId: "ws_1",
        generation: 1,
        tokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
      })
      expect(checkGenerationNeedsRebuild(db, 1, SHIPPED_FTS_TOKENIZER.tokenizer)).toEqual({
        required: true,
        reason: "tokenizer_mismatch",
        currentTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })

      // Case B: search_generation_meta records legacy tokenizer with no FTS5 tables created yet
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (2, 'ns2', 'cor_1', 4, 'fp', ?, '2026-12-27T00:00:00Z')",
      ).run(LEGACY_FTS_TOKENIZER.tokenizer)
      expect(checkGenerationNeedsRebuild(db, 2, SHIPPED_FTS_TOKENIZER.tokenizer)).toEqual({
        required: true,
        reason: "tokenizer_mismatch",
        currentTokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })
    } finally {
      db.close()
    }
  })
})
