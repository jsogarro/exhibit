import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it } from "vitest"

import { createFakeSearchBackend, createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { checkGenerationNeedsRebuild } from "../../../core/adapters/search-sqlite/ops"
import {
  ensureBaseIndexSchema,
  ensureVecTable,
  ensureWorkspaceFtsTables,
} from "../../../core/adapters/search-sqlite/schema"
import {
  FTS_BM25_WEIGHTS_V1,
  FTS_BM25_WEIGHTS_V2,
  ftsColumnsForRecipe,
  LEGACY_FIELD_RECIPE,
  SHIPPED_FIELD_RECIPE,
} from "../../../core/domain/search/field-recipe"
import { LEGACY_FTS_TOKENIZER, SHIPPED_FTS_TOKENIZER } from "../../../core/domain/search/tokenizer"

describe("core/domain/search/field-recipe", () => {
  it("pins v2 recipe with doc_metadata weighted strictly below title", () => {
    expect(LEGACY_FIELD_RECIPE).toBe("v1")
    expect(SHIPPED_FIELD_RECIPE).toBe("v2")
    const colsV2 = ftsColumnsForRecipe(SHIPPED_FIELD_RECIPE)
    const colsV1 = ftsColumnsForRecipe(LEGACY_FIELD_RECIPE)
    expect(colsV2).toContain("doc_metadata")
    expect(colsV1).not.toContain("doc_metadata")
    expect(FTS_BM25_WEIGHTS_V2).toHaveLength(colsV2.length)
    expect(FTS_BM25_WEIGHTS_V1).toHaveLength(colsV1.length)
    const titleWeight = FTS_BM25_WEIGHTS_V2[colsV2.indexOf("title")]
    const docMetaWeight = FTS_BM25_WEIGHTS_V2[colsV2.indexOf("doc_metadata")]
    expect(docMetaWeight).toBeLessThan(titleWeight)
    expect(docMetaWeight).toBeGreaterThan(0)
  })

  it("reports field_recipe_mismatch on FakeSearchIndex and both FTS-column and gen-meta checks in SqliteSearchIndex", async () => {
    const sharedState = createFakeSearchBackend()
    const legacyFake = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      fieldRecipe: LEGACY_FIELD_RECIPE,
      sharedState,
    })
    await legacyFake.ensure()
    const shippedFake = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
      sharedState,
    })
    expect(await shippedFake.needsRebuild?.()).toEqual({
      required: true,
      reason: "field_recipe_mismatch",
      currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      currentFieldRecipe: LEGACY_FIELD_RECIPE,
      expectedFieldRecipe: SHIPPED_FIELD_RECIPE,
    })

    const db = new BetterSqlite3(":memory:")
    try {
      ensureBaseIndexSchema(db)
      // Case A: meta claims v2, but FTS5 table still has legacy v1 columns (no doc_metadata)
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, field_recipe, created_at) VALUES (1, 'ns1', 'cor_1', 4, 'fp', ?, ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer, SHIPPED_FIELD_RECIPE)
      ensureWorkspaceFtsTables(db, {
        corpusId: "cor_1",
        workspaceId: "ws_1",
        generation: 1,
        tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        fieldRecipe: LEGACY_FIELD_RECIPE,
      })
      expect(
        checkGenerationNeedsRebuild(db, 1, SHIPPED_FTS_TOKENIZER.tokenizer, SHIPPED_FIELD_RECIPE),
      ).toEqual({
        required: true,
        reason: "field_recipe_mismatch",
        currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        currentFieldRecipe: LEGACY_FIELD_RECIPE,
        expectedFieldRecipe: SHIPPED_FIELD_RECIPE,
      })

      // Case B: meta records v1 with no FTS tables created yet
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, field_recipe, created_at) VALUES (2, 'ns2', 'cor_1', 4, 'fp', ?, ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer, LEGACY_FIELD_RECIPE)
      expect(
        checkGenerationNeedsRebuild(db, 2, SHIPPED_FTS_TOKENIZER.tokenizer, SHIPPED_FIELD_RECIPE),
      ).toEqual({
        required: true,
        reason: "field_recipe_mismatch",
        currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        currentFieldRecipe: LEGACY_FIELD_RECIPE,
        expectedFieldRecipe: SHIPPED_FIELD_RECIPE,
      })
    } finally {
      db.close()
    }
  })

  it("enforces rebuild check precedence (dims -> model_fingerprint -> tokenizer -> field_recipe) on Sqlite and Fake indexes", async () => {
    const expected = {
      tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      fieldRecipe: SHIPPED_FIELD_RECIPE,
      dims: 256,
      modelFingerprint: "openai/text-embedding-3-small:256",
    }

    const db = new BetterSqlite3(":memory:")
    try {
      sqliteVec.load(db)
      ensureBaseIndexSchema(db)
      const ins = db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, field_recipe, created_at) VALUES (?, ?, 'cor_1', ?, ?, ?, ?, '2026-12-27T00:00:00Z')",
      )

      // 1. All four mismatch -> dims_mismatch wins
      ins.run(1, "ns1", 1536, "other:1536", LEGACY_FTS_TOKENIZER.tokenizer, LEGACY_FIELD_RECIPE)
      ensureVecTable(db, 1, 1536)
      expect(checkGenerationNeedsRebuild(db, 1, expected).reason).toBe("dims_mismatch")

      // 2. Dims match; model_fingerprint, tokenizer, field_recipe mismatch -> model_fingerprint_mismatch wins
      ins.run(2, "ns2", 256, "other:256", LEGACY_FTS_TOKENIZER.tokenizer, LEGACY_FIELD_RECIPE)
      ensureVecTable(db, 2, 256)
      expect(checkGenerationNeedsRebuild(db, 2, expected).reason).toBe("model_fingerprint_mismatch")

      // 3. Dims & model_fingerprint match; tokenizer & field_recipe mismatch -> tokenizer_mismatch wins
      ins.run(3, "ns3", 256, expected.modelFingerprint, LEGACY_FTS_TOKENIZER.tokenizer, LEGACY_FIELD_RECIPE)
      ensureVecTable(db, 3, 256)
      expect(checkGenerationNeedsRebuild(db, 3, expected).reason).toBe("tokenizer_mismatch")

      // 4. Only field_recipe mismatches -> field_recipe_mismatch wins
      ins.run(4, "ns4", 256, expected.modelFingerprint, expected.tokenizer, LEGACY_FIELD_RECIPE)
      ensureVecTable(db, 4, 256)
      expect(checkGenerationNeedsRebuild(db, 4, expected).reason).toBe("field_recipe_mismatch")

      // 5. All four match -> required: false
      ins.run(5, "ns5", 256, expected.modelFingerprint, expected.tokenizer, expected.fieldRecipe)
      ensureVecTable(db, 5, 256)
      ensureWorkspaceFtsTables(db, {
        corpusId: "cor_1",
        workspaceId: "ws_1",
        generation: 5,
        tokenizer: expected.tokenizer,
        fieldRecipe: expected.fieldRecipe,
      })
      expect(checkGenerationNeedsRebuild(db, 5, expected).required).toBe(false)
    } finally {
      db.close()
    }

    const sharedState = createFakeSearchBackend()
    const legacyFake = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000002",
      generation: 1,
      dims: 1536,
      modelFingerprint: "other:1536",
      tokenizer: LEGACY_FTS_TOKENIZER.tokenizer,
      fieldRecipe: LEGACY_FIELD_RECIPE,
      sharedState,
    })
    await legacyFake.ensure()

    const checkFake = async (overrides: {
      readonly expectedDims: number
      readonly expectedModelFingerprint: string
      readonly tokenizer: string
      readonly fieldRecipe: string
    }) =>
      createFakeSearchIndex({
        corpusId: "cor_01J00000000000000000000002",
        generation: 1,
        dims: 1536,
        modelFingerprint: "other:1536",
        ...overrides,
        sharedState,
      }).needsRebuild?.()

    expect((await checkFake({ expectedDims: 256, expectedModelFingerprint: expected.modelFingerprint, tokenizer: expected.tokenizer, fieldRecipe: expected.fieldRecipe }))?.reason).toBe("dims_mismatch")
    expect((await checkFake({ expectedDims: 1536, expectedModelFingerprint: "different:1536", tokenizer: expected.tokenizer, fieldRecipe: expected.fieldRecipe }))?.reason).toBe("model_fingerprint_mismatch")
    expect((await checkFake({ expectedDims: 1536, expectedModelFingerprint: "other:1536", tokenizer: expected.tokenizer, fieldRecipe: expected.fieldRecipe }))?.reason).toBe("tokenizer_mismatch")
    expect((await checkFake({ expectedDims: 1536, expectedModelFingerprint: "other:1536", tokenizer: LEGACY_FTS_TOKENIZER.tokenizer, fieldRecipe: expected.fieldRecipe }))?.reason).toBe("field_recipe_mismatch")
    expect((await checkFake({ expectedDims: 1536, expectedModelFingerprint: "other:1536", tokenizer: LEGACY_FTS_TOKENIZER.tokenizer, fieldRecipe: LEGACY_FIELD_RECIPE }))?.required).toBe(false)
  })
})
