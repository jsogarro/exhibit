import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"
import { describe, expect, it } from "vitest"

import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { buildOpenRouterRequest } from "../../../core/adapters/gateway-openrouter/wire"
import { nodeHasher } from "../../../core/adapters/hash"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createFakeSearchBackend, createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { resolveEmbedSpec } from "../../../core/adapters/search-sqlite/managed"
import { checkGenerationNeedsRebuild } from "../../../core/adapters/search-sqlite/ops"
import { ensureBaseIndexSchema, ensureVecTable } from "../../../core/adapters/search-sqlite/schema"
import type { TransportRequest } from "../../../core/application/ports/gateway"
import { route } from "../../../core/domain/ai/route"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import { TASKS } from "../../../core/domain/ai/tasks"
import type { Id } from "../../../core/domain/ids"
import { SHIPPED_FTS_TOKENIZER } from "../../../core/domain/search/tokenizer"

const WS_A = "ws_01J000000000000000000010E1" as Id<"ws">
const DV_1 = "dv_01J000000000000000000010E1" as Id<"dv">

function parseJsonBody(init: RequestInit): Record<string, unknown> {
  expect(typeof init.body).toBe("string")
  return JSON.parse(init.body as string) as Record<string, unknown>
}

function makeTransportReq(params: {
  readonly payloadDims?: number
  readonly routeDims?: number
}): TransportRequest {
  return {
    task: "embed.text",
    model: "openai/text-embedding-3-small",
    ruleId: "embed-text-v1",
    rowVersion: "a".repeat(64),
    tableVersion: "b".repeat(64),
    privacy: "no_train",
    provider: {
      order: ["OpenAI"],
      allowFallbacks: false,
      dataCollection: "deny",
      zdr: true,
      local: false,
    },
    params: {
      temperature: 0,
      maxOutputTokens: 1,
      ...(params.routeDims === undefined ? {} : { dimensions: params.routeDims }),
    },
    payload: {
      kind: "embeddings",
      input: ["Quarterly revenue rose 12%"],
      ...(params.payloadDims === undefined ? {} : { dimensions: params.payloadDims }),
    },
    inputSha256: "c".repeat(64),
    cacheKey: "d".repeat(64),
    hopIndex: 0,
  }
}

describe("256-dim embeddings routing, wire format, cache key, and rebuild check", () => {
  it("pins embed.text to openai/text-embedding-3-small with dimensions=256 and resolves 256 dims", () => {
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))

    const cloudDecision = route(table, {
      workspaceId: WS_A,
      task: "embed.text",
      inputs: { approxInputTokens: 64 },
      constraints: { privacy: "no_train", maxCostUsd: 1 },
      jobId: null,
    })
    expect(cloudDecision.model).toBe("openai/text-embedding-3-small")
    expect(cloudDecision.params.dimensions).toBe(256)
    expect(resolveEmbedSpec(table, "no_train")).toEqual({
      dims: 256,
      modelFingerprint: "openai/text-embedding-3-small:256",
    })

    const localDecision = route(table, {
      workspaceId: WS_A,
      task: "embed.text",
      inputs: { approxInputTokens: 64 },
      constraints: { privacy: "local_only", maxCostUsd: 0 },
      jobId: null,
    })
    expect(localDecision.model).toBe("local/nomic-embed-text")
    expect(localDecision.params.dimensions).toBeUndefined()
    expect(resolveEmbedSpec(table, "local_only")).toEqual({
      dims: 768,
      modelFingerprint: "local/nomic-embed-text:768",
    })

    const stageMap = Object.fromEntries(TASKS.map((t) => [t, { stage: "exempt" as const, reason: "test" }]))
    const emptyTable = validateRuleTable({
      rawTable: { schemaVersion: "cs.routes/1", date: "2026-12-26", rules: [] },
      catalog: {
        date: "2026-12-26",
        models: [{ id: "local/empty", providers: ["local"], capabilities: [], contextLength: 1024, zdr: true, local: true }],
      },
      prices: { date: "2026-12-26", models: {} },
      stageMap,
      runSummaries: {},
      hasher: nodeHasher,
      mode: "runtime",
    })
    expect(resolveEmbedSpec(emptyTable, "no_train")).toEqual({
      dims: 256,
      modelFingerprint: "openai/text-embedding-3-small:256",
    })
  })

  it("sends dimensions in OpenRouter POST /embeddings body from route params or payload and omits it when unset", () => {
    const signal = new AbortController().signal

    const fromRoute = buildOpenRouterRequest({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      req: makeTransportReq({ routeDims: 256 }),
      signal,
    })
    expect(fromRoute.url).toBe("https://openrouter.ai/api/v1/embeddings")
    expect(parseJsonBody(fromRoute.init).dimensions).toBe(256)

    const fromPayload = buildOpenRouterRequest({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      req: makeTransportReq({ routeDims: 256, payloadDims: 1536 }),
      signal,
    })
    expect(parseJsonBody(fromPayload.init).dimensions).toBe(1536)

    const omitted = buildOpenRouterRequest({
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "test-key",
      req: makeTransportReq({}),
      signal,
    })
    expect("dimensions" in parseJsonBody(omitted.init)).toBe(false)
  })

  it("keys embed_cache by dims so 1536-dim cached entries are never served for 256-dim requests", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w10e-cache-"))
    try {
      const cache = createSqliteEmbedCache({
        dbPath: path.join(dir, "embeddings.db"),
        role: "worker",
      })
      try {
        const inputSha256 = nodeHasher.sha256("synthetic chart series revenue 2025")
        const model = "openai/text-embedding-3-small"
        const vec1536 = new Float32Array(1536).fill(0.25)
        await cache.putWithOwner({
          workspaceId: WS_A,
          documentVersionId: DV_1,
          model,
          dims: 1536,
          inputSha256,
          vector: vec1536,
        })

        // 256-dim lookup MUST miss the 1536-dim cache entry
        const miss256 = await cache.get({ workspaceId: WS_A, model, dims: 256, inputSha256 })
        expect(miss256).toBeNull()

        // Storing 256-dim vector coexists cleanly with 1536-dim entry and returns 256-dim vector
        const vec256 = new Float32Array(256).fill(0.5)
        await cache.putWithOwner({
          workspaceId: WS_A,
          documentVersionId: DV_1,
          model,
          dims: 256,
          inputSha256,
          vector: vec256,
        })

        const hit256 = await cache.get({ workspaceId: WS_A, model, dims: 256, inputSha256 })
        const hit1536 = await cache.get({ workspaceId: WS_A, model, dims: 1536, inputSha256 })
        expect(hit256).toHaveLength(256)
        expect(hit256?.[0]).toBeCloseTo(0.5)
        expect(hit1536).toHaveLength(1536)
        expect(hit1536?.[0]).toBeCloseTo(0.25)
      } finally {
        cache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("detects dims_mismatch (meta and vec0 DDL) and model_fingerprint_mismatch on Sqlite and Fake indexes", async () => {
    const db = new BetterSqlite3(":memory:")
    try {
      sqliteVec.load(db)
      ensureBaseIndexSchema(db)

      // Case A: search_generation_meta records dims=1536
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (1, 'ns1', 'cor_1', 1536, 'openai/text-embedding-3-small:1536', ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer)
      expect(
        checkGenerationNeedsRebuild(db, 1, {
          tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
          dims: 256,
          modelFingerprint: "openai/text-embedding-3-small:256",
        }),
      ).toEqual({
        required: true,
        reason: "dims_mismatch",
        currentDims: 1536,
        expectedDims: 256,
      })

      // Case B: search_generation_meta claims 256, but vec_g2 DDL still uses FLOAT[1536]
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (2, 'ns2', 'cor_1', 256, 'openai/text-embedding-3-small:256', ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer)
      ensureVecTable(db, 2, 1536)
      expect(
        checkGenerationNeedsRebuild(db, 2, {
          tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
          dims: 256,
          modelFingerprint: "openai/text-embedding-3-small:256",
        }),
      ).toEqual({
        required: true,
        reason: "dims_mismatch",
        currentDims: 1536,
        expectedDims: 256,
      })

      // Case C: dims match (256) but model_fingerprint differs
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (3, 'ns3', 'cor_1', 256, 'other/embed:256', ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer)
      ensureVecTable(db, 3, 256)
      expect(
        checkGenerationNeedsRebuild(db, 3, {
          tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
          dims: 256,
          modelFingerprint: "openai/text-embedding-3-small:256",
        }),
      ).toEqual({
        required: true,
        reason: "model_fingerprint_mismatch",
        currentModelFingerprint: "other/embed:256",
        expectedModelFingerprint: "openai/text-embedding-3-small:256",
      })

      // Case D: matching dims, model_fingerprint, and tokenizer
      db.prepare(
        "INSERT INTO search_generation_meta (generation, namespace, corpus_id, dims, model_fingerprint, tokenizer, created_at) VALUES (4, 'ns4', 'cor_1', 256, 'openai/text-embedding-3-small:256', ?, '2026-12-27T00:00:00Z')",
      ).run(SHIPPED_FTS_TOKENIZER.tokenizer)
      ensureVecTable(db, 4, 256)
      expect(
        checkGenerationNeedsRebuild(db, 4, {
          tokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
          dims: 256,
          modelFingerprint: "openai/text-embedding-3-small:256",
        }),
      ).toEqual({
        required: false,
        currentTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
        expectedTokenizer: SHIPPED_FTS_TOKENIZER.tokenizer,
      })
    } finally {
      db.close()
    }

    const sharedState = createFakeSearchBackend()
    const fake1536 = createFakeSearchIndex({
      corpusId: "cor_01J000000000000000000010E1",
      generation: 1,
      dims: 1536,
      modelFingerprint: "openai/text-embedding-3-small:1536",
      sharedState,
    })
    await fake1536.ensure()

    const fakeExpect256 = createFakeSearchIndex({
      corpusId: "cor_01J000000000000000000010E1",
      generation: 1,
      dims: 1536,
      modelFingerprint: "openai/text-embedding-3-small:1536",
      expectedDims: 256,
      expectedModelFingerprint: "openai/text-embedding-3-small:256",
      sharedState,
    })
    expect(await fakeExpect256.needsRebuild?.()).toEqual({
      required: true,
      reason: "dims_mismatch",
      currentDims: 1536,
      expectedDims: 256,
    })

    const fakeExpectOtherFp = createFakeSearchIndex({
      corpusId: "cor_01J000000000000000000010E1",
      generation: 1,
      dims: 1536,
      modelFingerprint: "openai/text-embedding-3-small:1536",
      expectedDims: 1536,
      expectedModelFingerprint: "other/model:1536",
      sharedState,
    })
    expect(await fakeExpectOtherFp.needsRebuild?.()).toEqual({
      required: true,
      reason: "model_fingerprint_mismatch",
      currentModelFingerprint: "openai/text-embedding-3-small:1536",
      expectedModelFingerprint: "other/model:1536",
    })
  })
})
