import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { VectorWorkerTimeoutError } from "../../../core/adapters/search-sqlite/vector-client"
import type { LocalUserPrincipal, Principal } from "../../../core/application/local/principal"
import type { Gateway, UsageMeter } from "../../../core/application/ports/gateway"
import {
  embedQueryVector,
  fuseArmsToRanked,
  maybeRerankTopCandidates,
  principalWorkspaceId,
  runKeywordArm,
} from "../../../core/application/search/arms"
import { createHmacCursorSigner, ensureCursorSecret } from "../../../core/application/search/cursor-hmac"
import { buildIndexFilter, parseBrowseCursor, parseSearchOffset } from "../../../core/application/search/hydrate"
import { createSearchService } from "../../../core/application/search/service"
import type { SearchCatalogStore } from "../../../core/application/search/types"
import type { RouteDecision, RouteRequest } from "../../../core/domain/ai/route"
import type { Id } from "../../../core/domain/ids"
import { decodeCursor, encodeCursor, InvalidCursorError } from "../../../core/domain/search/cursor"
import { parseStrengthCalibration } from "../../../core/domain/search/strength"

const WS = "ws_01J00000000000000000000001" as Id<"ws">
const USR = "usr_01J00000000000000000000001" as Id<"usr">
const DOC = "doc_01J00000000000000000000001" as Id<"doc">
const DV = "dv_01J00000000000000000000001" as Id<"dv">
const ITM = "itm_01J00000000000000000000001" as Id<"itm">
const ITV1 = "itv_01J00000000000000000000001" as Id<"itv">
const ITV2 = "itv_01J00000000000000000000002" as Id<"itv">
const USER_PRINCIPAL: LocalUserPrincipal = { kind: "user", userId: USR, workspaceId: WS, role: "owner", via: "local" }

const TEST_CAL = parseStrengthCalibration({
  schemaVersion: "cs.calibration.strength/1",
  placeholder: true,
  measuredRows: {},
  intercept: -1.4,
  weights: { bm25InvRank: 1.6, bm25NormScore: 1.2, vectorCosine: 2.1, armsAgreeing: 1.1, rerankScore: 1.5, matchedTitleOrCells: 0.8 },
  strongThreshold: 0.55,
})

function stubRouteDecision(task: RouteDecision["task"]): RouteDecision {
  return {
    tableVersion: "t1", rowVersion: "a".repeat(64), ruleId: "r1", task, model: "m1", fallbacks: [],
    provider: { order: [], allowFallbacks: false, dataCollection: "deny", zdr: false, local: false },
    params: { temperature: 0, maxOutputTokens: 16 }, costCeilingUsd: 0.001,
  }
}

function makeMeter(allow = true): UsageMeter {
  return {
    reserve: () => Promise.resolve(allow ? { ok: true, reservation: { id: "res_1", workspaceId: WS, userId: USR, task: "rerank", estimateMicros: 100 } } : { ok: false, reason: "daily_cap" }),
    settle: () => Promise.resolve(),
    release: () => Promise.resolve(),
    summary: () => Promise.resolve({ dayMicros: 0, monthMicros: 0, byTask: {} }),
  } as unknown as UsageMeter
}

function makeGateway(opts: { readonly routeFail?: boolean; readonly callRaw?: unknown; readonly callThrow?: Error }): Gateway {
  return {
    route: (req: RouteRequest) => {
      if (opts.routeFail) throw new Error("no route")
      return stubRouteDecision(req.task)
    },
    call: async <T>(_req: RouteRequest, _payload: unknown, parse: (raw: unknown) => T) => {
      if (opts.callThrow) throw opts.callThrow
      return await Promise.resolve({
        value: parse(opts.callRaw),
        decision: stubRouteDecision("rerank"),
        actualModel: "m1",
        actualProvider: "p1",
        costMicros: 1,
        latencyMs: 1,
        inputTokens: 1,
        outputTokens: 1,
      })
    },
  } as unknown as Gateway
}

describe("search arms, rerank, cursors, and degradation branches", () => {
  it("reranks close-margin candidates and handles skip, deny, error, and invalid payloads", async () => {
    const base = fuseArmsToRanked({
      kwCandidates: [
        { docId: ITV1, rank: 1, score: 1.0, arm: "text", matchedFields: ["title"] },
        { docId: ITV2, rank: 2, score: 1.0, arm: "text", matchedFields: ["title"] },
      ],
      vecCandidates: [
        { docId: ITV2, rank: 1, score: 0.9, arm: "vector", matchedFields: ["vector"] },
        { docId: ITV1, rank: 2, score: 0.9, arm: "vector", matchedFields: ["vector"] },
      ],
      orFallbackIds: new Set(),
      mode: "hybrid",
    })
    const sysPrincipal: Principal = { kind: "system", job: "job_01J00000000000000000000001", actAs: USER_PRINCIPAL }
    expect(principalWorkspaceId(sysPrincipal)).toBe(WS)

    const okRes = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ callRaw: { results: [{ index: 1, relevance_score: 0.99 }] } }), usageMeter: makeMeter(true) },
      principal: sysPrincipal, queryText: "revenue", isParaphrase: true, candidates: base, requestId: "r1",
    })
    expect(okRes.rerankSkipped).toBe(false)
    expect(okRes.candidates[0].docId).toBe(ITV2)

    const emptyRes = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ callRaw: { results: "bad" } }), usageMeter: makeMeter(true) },
      principal: USER_PRINCIPAL, queryText: "revenue", isParaphrase: true, candidates: base, requestId: "r2",
    })
    expect(emptyRes.candidates.map((c) => c.docId)).toEqual(base.map((c) => c.docId))

    const denied = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ callRaw: {} }), usageMeter: makeMeter(false) },
      principal: USER_PRINCIPAL, queryText: "revenue", isParaphrase: true, candidates: base, requestId: "r3",
    })
    expect(denied.rerankSkipped).toBe(true)

    const errored = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ callThrow: new Error("timeout") }), usageMeter: makeMeter(true) },
      principal: USER_PRINCIPAL, queryText: "revenue", isParaphrase: true, candidates: base, requestId: "r4",
    })
    expect(errored.rerankSkipped).toBe(true)

    const unroutable = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ routeFail: true }), usageMeter: makeMeter(true) },
      principal: USER_PRINCIPAL, queryText: "revenue", isParaphrase: true, candidates: base, requestId: "r5",
    })
    expect(unroutable.rerankSkipped).toBe(false)

    const wide = [base[0], { ...base[1], score: base[0].score - 0.5 }]
    const skippedMargin = await maybeRerankTopCandidates({
      deps: { gateway: makeGateway({ callRaw: {} }), usageMeter: makeMeter(true) },
      principal: USER_PRINCIPAL, queryText: "revenue", isParaphrase: false, candidates: wide, requestId: "r6",
    })
    expect(skippedMargin.rerankSkipped).toBe(false)
  })

  it("handles embedQueryVector errors, alias keyword arm, filters, and cursor validation", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-cursor-"))
    try {
      const s1 = ensureCursorSecret(tmp)
      const s2 = ensureCursorSecret(tmp)
      expect(s1).toBe(s2)
      const signer = createHmacCursorSigner(() => s1)
      expect(signer.verify("abc", "short")).toBe(false)
      expect(() => decodeCursor(encodeCursor({ kind: "search", offset: -1 }, signer), signer)).not.toThrow()
      expect(() => parseSearchOffset(encodeCursor({ kind: "search", offset: -1 }, signer), signer)).toThrow(InvalidCursorError)
      expect(() => parseBrowseCursor(encodeCursor({ kind: "search", offset: 0 }, signer), signer)).toThrow(InvalidCursorError)
      const arrayBody = Buffer.from("[]").toString("base64url")
      expect(() => decodeCursor(`${arrayBody}.${signer.sign(arrayBody)}`, signer)).toThrow(InvalidCursorError)
      const badB64 = "not$valid"
      expect(() => decodeCursor(`${badB64}.${signer.sign(badB64)}`, signer)).toThrow(InvalidCursorError)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    const filter = buildIndexFilter(WS, {
      kind: "chart", documentId: DOC, seriesId: "pser_01J00000000000000000000001",
      publisherId: "pub_01J00000000000000000000001", editionFrom: "2024-01", editionTo: "2026-12",
    })
    expect(filter.editionPeriod).toEqual({ from: "2024-01", to: "2026-12" })

    const idx = createFakeSearchIndex({ corpusId: "c1", generation: 1, dims: 2, modelFingerprint: "fp" })
    await idx.ensure()
    await idx.upsert([
      { docId: ITV1, workspaceId: WS, corpusId: "c1", documentId: DOC, documentVersionId: DV, itemId: ITM, kind: "chart", title: "GDP", text: "gdp growth" },
      { docId: ITV2, workspaceId: WS, corpusId: "c1", documentId: DOC, documentVersionId: DV, itemId: ITM, kind: "chart", title: "Gross Domestic Product", text: "gross domestic product outlook" },
    ])
    const aliasRes = await runKeywordArm({ index: idx, queryText: "gdp", expandedText: "Gross Domestic Product", filter: { workspaceId: WS }, fetchLimit: 10 })
    expect(aliasRes.candidates.map((c) => c.docId)).toEqual([ITV1, ITV2])
    const emptyKw = await runKeywordArm({ index: idx, queryText: "!!!", filter: { workspaceId: WS }, fetchLimit: 10 })
    expect(emptyKw.candidates).toEqual([])

    await expect(embedQueryVector({ deps: {}, principal: USER_PRINCIPAL, text: "a", dims: 2, requestId: "r" })).rejects.toThrow("Gateway not configured")
    const hasher = { sha256: (s: string | Uint8Array) => (typeof s === "string" ? s : Buffer.from(s).toString("hex")) }
    await expect(
      embedQueryVector({ deps: { gateway: makeGateway({ callRaw: {} }), usageMeter: makeMeter(false), hasher }, principal: USER_PRINCIPAL, text: "a", dims: 2, requestId: "r" }),
    ).rejects.toThrow("budget denied")
    await expect(
      embedQueryVector({ deps: { gateway: makeGateway({ callRaw: { embeddings: [[1]] } }), usageMeter: makeMeter(true), hasher }, principal: USER_PRINCIPAL, text: "a", dims: 2, requestId: "r" }),
    ).rejects.toThrow("Expected single 2-dim embedding")
    await expect(
      embedQueryVector({ deps: { gateway: makeGateway({ callRaw: "nope" }), usageMeter: makeMeter(true), hasher }, principal: USER_PRINCIPAL, text: "a", dims: 2, requestId: "r" }),
    ).rejects.toThrow("Invalid embedding response")
  })

  it("covers semantic index_building, vector timeout degradation, missing similarTo seed, and empty suggest", async () => {
    const idx = createFakeSearchIndex({ corpusId: "c1", generation: 1, dims: 2, modelFingerprint: "fp" })
    await idx.ensure()
    await idx.upsert([
      { docId: ITV1, workspaceId: WS, corpusId: "c1", documentId: DOC, documentVersionId: DV, itemId: ITM, kind: "chart", title: "Alpha", text: "alpha", vector: new Float32Array([1, 0]) },
    ])
    const catalog: SearchCatalogStore = {
      hydrateLive: () => Promise.resolve({ items: [], dropped: 0 }),
      facetCounts: () => Promise.resolve({ kinds: { chart: 1, table: 0 }, documents: [], publishers: [], series: [], editions: [] }),
      getCoverage: () => Promise.resolve({ keywordReady: 2, vectorReady: 1, total: 2 }),
      listSuggestions: () => Promise.resolve([]),
      browseLiveItems: () => Promise.resolve({ items: [], nextCursorId: null }),
      getSimilarSeed: () => Promise.resolve(null),
      getFamilyItemIds: () => Promise.resolve([]),
    }
    const signer = createHmacCursorSigner(() => "secret")
    const gw = makeGateway({ callRaw: { embeddings: [[1, 0]] } })
    const svc = createSearchService({
      getActiveIndex: () => idx, catalog, calibration: TEST_CAL, cursorSigner: signer, aliases: {},
      gateway: gw, usageMeter: makeMeter(true), hasher: { sha256: (s: string | Uint8Array) => (typeof s === "string" ? s : Buffer.from(s).toString("hex")) },
    })

    const semRes = await svc.search(USER_PRINCIPAL, { q: "alpha", mode: "semantic" }, { requestId: "r-sem" })
    expect(semRes.meta.degraded).toBe(true)
    expect(semRes.meta.degradedReason).toBe("index_building")

    const simMissing = await svc.search(USER_PRINCIPAL, { similarTo: ITV1 }, { requestId: "r-sim" })
    expect(simMissing.meta.abstained).toBe(true)
    expect(await svc.suggest(USER_PRINCIPAL, "   ")).toEqual({ suggestions: [] })

    const timeoutIdx = {
      ...idx,
      queryVector: () => Promise.reject(new VectorWorkerTimeoutError(50)),
    }
    const timeoutSvc = createSearchService({
      getActiveIndex: () => timeoutIdx, catalog, calibration: TEST_CAL, cursorSigner: signer, aliases: {},
      gateway: gw, usageMeter: makeMeter(true), hasher: { sha256: (s: string | Uint8Array) => (typeof s === "string" ? s : Buffer.from(s).toString("hex")) },
    })
    const toRes = await timeoutSvc.search(USER_PRINCIPAL, { q: "alpha", mode: "hybrid" }, { requestId: "r-to" })
    expect(toRes.meta.degradedReason).toBe("timeout")

    const semFailSvc = createSearchService({
      getActiveIndex: () => timeoutIdx, catalog, calibration: TEST_CAL, cursorSigner: signer, aliases: {},
      gateway: gw, usageMeter: makeMeter(true), hasher: { sha256: (s: string | Uint8Array) => (typeof s === "string" ? s : Buffer.from(s).toString("hex")) },
    })
    const sfRes = await semFailSvc.search(USER_PRINCIPAL, { q: "alpha", mode: "semantic" }, { requestId: "r-sf" })
    expect(sfRes.meta.degradedReason).toBe("semantic_unavailable")
  })
})
