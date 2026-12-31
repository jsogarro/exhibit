import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import {
  estimateInputTokens,
  prepareEmbedTextRoute,
  truncateToTokenLimit,
} from "../../../core/application/ai/embed-text"
import { createGateway } from "../../../core/application/ai/gateway"
import { embedBatchTexts } from "../../../core/application/index/embed-batch"
import { createIndexService } from "../../../core/application/index/jobs"
import type { IndexableItemRow, IndexCatalogStore, IndexStateUpdate } from "../../../core/application/index/types"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import type { EmbedCache } from "../../../core/application/ports/embed-cache"
import type { Gateway, ModelPayload, TransportRequest } from "../../../core/application/ports/gateway"
import type { LeaseStore } from "../../../core/application/ports/lease"
import type { SearchIndex } from "../../../core/application/ports/search-index"
import { embedQueryVector } from "../../../core/application/search/arms"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import { ConfigSchema } from "../../../core/config/schema"
import type { PrivacyLevel } from "../../../core/domain/ai/privacy"
import { route, RouteError, type RouteRequest } from "../../../core/domain/ai/route"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import { TASKS } from "../../../core/domain/ai/tasks"
import type { Id } from "../../../core/domain/ids"

const WS = "ws_01J000000000000000000010G1" as Id<"ws">
const USR = "usr_01J000000000000000000010G1" as Id<"usr">
const DOC = "doc_01J000000000000000000010G1" as Id<"doc">
const DV = "dv_01J000000000000000000010G1" as Id<"dv">
const SCOPE: WorkspaceScope = { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-w10g" }
const PRINCIPAL: LocalUserPrincipal = { kind: "user", userId: USR, workspaceId: WS, role: "owner", via: "local" }
const CLOCK = { now: () => new Date("2026-12-27T12:00:00.000Z") }

function makeRow(index: number, overrides?: Partial<IndexableItemRow>): IndexableItemRow {
  const suffix = String(index).padStart(4, "0")
  return {
    itemVersionId: `itv_01J0000000000000000000${suffix}` as Id<"itv">,
    itemId: `itm_01J0000000000000000000${suffix}` as Id<"itm">,
    workspaceId: WS,
    documentId: DOC,
    documentVersionId: DV,
    kind: "chart",
    title: `Synthetic Chart ${suffix}`,
    caption: `Quarterly revenue trend ${suffix}`,
    seriesNames: "Revenue",
    axisLabels: "Quarter USD",
    headers: "",
    cells: "",
    summary: `Summary ${suffix}`,
    pageContext: "",
    searchText: `synthetic chart ${suffix} quarterly revenue`,
    ...overrides,
  }
}

function embedCacheKey(p: {
  readonly workspaceId: string
  readonly model: string
  readonly dims: number
  readonly inputSha256: string
}): string {
  return `${p.workspaceId}:${p.model}:${String(p.dims)}:${p.inputSha256}`
}

function makeMemoryEmbedCache(): EmbedCache {
  const map = new Map<string, Float32Array>()
  return {
    get: (p) => Promise.resolve(map.get(embedCacheKey(p)) ?? null),
    put: (p) => {
      map.set(embedCacheKey(p), new Float32Array(p.vector))
      return Promise.resolve(true)
    },
    recordOwner: () => Promise.resolve(),
    putWithOwner: (p) => {
      map.set(embedCacheKey(p), new Float32Array(p.vector))
      return Promise.resolve()
    },
    listOwners: () => Promise.resolve([]),
  }
}

function extractEmbeddingInputs(payload: ModelPayload): readonly string[] {
  if (payload.kind !== "embeddings") return []
  return typeof payload.input === "string" ? [payload.input] : payload.input
}

function makeFakeEmbeddingTransport(dims: number) {
  return createFakeGatewayTransport((req: TransportRequest) => {
    if (req.payload.kind !== "embeddings") {
      return { kind: "error", message: `Unexpected payload kind ${req.payload.kind}` }
    }
    const inputs = extractEmbeddingInputs(req.payload)
    const embeddings = inputs.map((_, i) => {
      const vec = Array.from({ length: dims }, () => 0)
      vec[i % dims] = 1
      return vec
    })
    return {
      kind: "ok",
      payload: { embeddings },
      actualModel: req.model,
      actualProvider: req.provider.order[0] ?? "OpenAI",
      inputTokens: inputs.length * 16,
      outputTokens: 0,
      providerCostUsd: 0.0001,
      latencyMs: 5,
    }
  })
}

function spyGateway(inner: Gateway): {
  readonly gateway: Gateway
  readonly routeReqs: RouteRequest[]
  readonly callReqs: RouteRequest[]
  readonly callPayloads: ModelPayload[]
} {
  const routeReqs: RouteRequest[] = []
  const callReqs: RouteRequest[] = []
  const callPayloads: ModelPayload[] = []
  const callImpl: Gateway["call"] = (...args) => {
    const [req, payload, parse, options] = args
    callReqs.push(req)
    callPayloads.push(payload)
    return inner.call(req, payload, parse, options)
  }
  const gateway: Gateway = {
    route(req) {
      routeReqs.push(req)
      return inner.route(req)
    },
    call: callImpl,
  }
  return { gateway, routeReqs, callReqs, callPayloads }
}

function createIndexHarness(opts: {
  readonly rows: readonly IndexableItemRow[]
  readonly batchSize?: number
  readonly privacyLevel?: PrivacyLevel
  readonly dims?: number
}) {
  const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
  const dims = opts.dims ?? 256
  const transport = makeFakeEmbeddingTransport(dims)
  const meter = createUsageMeter({
    store: createMemoryUsageStore(),
    clock: CLOCK,
    idGen: createNodeIdGen(CLOCK),
  })
  const baseGateway = createGateway({
    table,
    transport,
    meter,
    hasher: nodeHasher,
    clock: CLOCK,
    idGen: createNodeIdGen(CLOCK),
    role: "worker",
  })
  const spy = spyGateway(baseGateway)
  const idx = createFakeSearchIndex({
    corpusId: "cor_w10g",
    generation: 1,
    dims,
    modelFingerprint: `openai/text-embedding-3-small:${String(dims)}`,
  })
  const stateUpdates: IndexStateUpdate[] = []
  const store: IndexCatalogStore = {
    getCorpusId: () => Promise.resolve("cor_w10g"),
    listVersionItemsBatch: ({ afterId, limit }) => {
      const filtered = afterId ? opts.rows.filter((r) => r.itemVersionId > afterId) : [...opts.rows]
      return Promise.resolve(filtered.slice(0, limit))
    },
    listLiveItemsBatch: () => Promise.resolve([]),
    listVersionItemIds: () => Promise.resolve(opts.rows.map((r) => r.itemVersionId)),
    listLiveItemIds: () => Promise.resolve([]),
    getItemsByIds: () => Promise.resolve([]),
    upsertIndexState: (u) => {
      stateUpdates.push(u)
      return Promise.resolve()
    },
    ensureActiveGeneration: (p) => Promise.resolve({ ...p, generation: 1, state: "active" }),
    createBuildingGeneration: (p) => Promise.resolve({ ...p, state: "building" }),
    switchActiveGeneration: () => Promise.resolve(),
    getRollbackRetentionInfo: () => Promise.resolve(null),
    reconcileCorpusStats: () => Promise.resolve(),
  }
  const leases: LeaseStore = {
    acquire: () => Promise.resolve({ name: "l", ownerId: "o", epoch: 1, expiresAt: "" }),
    renew: () => Promise.resolve(true),
    release: () => Promise.resolve(),
  }
  const embedCache = makeMemoryEmbedCache()
  const batchSize = opts.batchSize ?? ConfigSchema.parse({}).CS_INDEX_BATCH_SIZE
  let activeIdx: SearchIndex = idx
  const service = createIndexService({
    store,
    indexFactory: {
      getActiveIndex: () => activeIdx,
      openGeneration: () => Promise.resolve(idx),
      setActiveIndex: (next) => {
        activeIdx = next
      },
    },
    embedCache,
    gateway: spy.gateway,
    usageMeter: meter,
    leases,
    clock: CLOCK,
    hasher: nodeHasher,
    batchSize,
    vectorStoreEnabled: true,
    indexImagesEnabled: false,
    privacyLevel: opts.privacyLevel ?? "no_train",
    getLocalPrincipal: () => Promise.resolve(PRINCIPAL),
  })
  return { service, idx, transport, spy, stateUpdates, meter, table, embedCache }
}

describe("embedding batch and query per-input token routing", () => {
  it("routes and embeds a document with >= 64 items under the shipped route table and default batch size", async () => {
    const defaultBatchSize = ConfigSchema.parse({}).CS_INDEX_BATCH_SIZE
    expect(defaultBatchSize).toBe(64)

    const rows = Array.from({ length: 70 }, (_, i) => makeRow(i + 1))
    const harness = createIndexHarness({ rows, batchSize: defaultBatchSize })

    const kwRes = await harness.service.indexKeywordForVersion(SCOPE, DV)
    expect(kwRes.indexed).toBe(70)

    const vecRes = await harness.service.indexVectorsForVersion(SCOPE, DV)
    expect(vecRes.vectorState).toBe("ready")
    expect(vecRes.embedded).toBe(70)
    expect(vecRes.canceled).toBe(false)

    const stats = await harness.idx.stats()
    expect(stats.docs).toBe(70)
    expect(stats.vectors).toBe(70)

    expect(harness.transport.requests).toHaveLength(2)
    expect(harness.transport.requests[0].ruleId).toBe("embed-text-v1")
    expect(harness.transport.requests[0].model).toBe("openai/text-embedding-3-small")
    expect(harness.transport.requests[0].params.dimensions).toBe(256)
    expect(extractEmbeddingInputs(harness.transport.requests[0].payload)).toHaveLength(64)
    expect(extractEmbeddingInputs(harness.transport.requests[1].payload)).toHaveLength(6)

    for (const callReq of harness.spy.callReqs) {
      const approx = callReq.inputs.approxInputTokens
      expect(approx).toBeDefined()
      expect(approx ?? Number.POSITIVE_INFINITY).toBeLessThan(8192)
    }
  })

  it("routes embedBatchTexts using the largest single input token estimate, not batch total", async () => {
    const rows = [
      makeRow(1, { searchText: "short" }),
      makeRow(2, { searchText: "x".repeat(4_800) }),
      ...Array.from({ length: 62 }, (_, i) => makeRow(i + 3, { searchText: "tiny" })),
    ]
    const harness = createIndexHarness({ rows, batchSize: 64 })
    await harness.service.indexKeywordForVersion(SCOPE, DV)
    const vecRes = await harness.service.indexVectorsForVersion(SCOPE, DV)

    expect(vecRes.vectorState).toBe("ready")
    expect(vecRes.embedded).toBe(64)
    expect(harness.spy.callReqs).toHaveLength(1)
    const approx = harness.spy.callReqs[0].inputs.approxInputTokens ?? 0
    // Largest item is ~4,880 chars -> ~1,220 tokens (far above 512 and far below 64 * 128 = 8,192)
    expect(approx).toBeGreaterThan(1_200)
    expect(approx).toBeLessThan(1_300)
  })

  it("truncates an oversized batch input to the routed row limit while keeping normal items intact", async () => {
    const oversizedSearch = "word ".repeat(10_000) // 50,000 chars -> 12,500 est tokens > 8,192
    const rows = [
      makeRow(1, { title: "Normal Chart", searchText: "normal quarterly revenue" }),
      makeRow(2, { title: "Huge Table", searchText: oversizedSearch }),
    ]
    const harness = createIndexHarness({ rows, batchSize: 64 })
    await harness.service.indexKeywordForVersion(SCOPE, DV)

    const vecRes = await harness.service.indexVectorsForVersion(SCOPE, DV)
    expect(vecRes.vectorState).toBe("ready")
    expect(vecRes.embedded).toBe(2)
    expect(harness.transport.requests).toHaveLength(1)

    const sentInputs = extractEmbeddingInputs(harness.transport.requests[0].payload)
    expect(sentInputs).toHaveLength(2)
    expect(sentInputs[0]).toContain("normal quarterly revenue")
    expect(sentInputs[1].startsWith("Huge Table")).toBe(true)
    expect(sentInputs[1].length).toBeLessThanOrEqual(8191 * 4)
    expect(Math.ceil(sentInputs[1].length / 4)).toBeLessThan(8192)
    expect(harness.spy.callReqs[0].inputs.approxInputTokens).toBe(8191)

    // Re-running hits cache for both normal and truncated oversized item with zero new gateway calls
    const rerun = await harness.service.indexVectorsForVersion(SCOPE, DV)
    expect(rerun.vectorState).toBe("ready")
    expect(rerun.cacheHits).toBe(2)
    expect(harness.transport.requests).toHaveLength(1)
  })

  it("truncates an oversized batch input to model contextLength under local_only privacy", async () => {
    const rows = [makeRow(1, { title: "Local Huge", searchText: "z".repeat(45_000) })]
    const harness = createIndexHarness({ rows, batchSize: 64, privacyLevel: "local_only", dims: 768 })
    await harness.service.indexKeywordForVersion(SCOPE, DV)

    const vecRes = await harness.service.indexVectorsForVersion(SCOPE, DV)
    expect(vecRes.vectorState).toBe("ready")
    expect(vecRes.embedded).toBe(1)
    expect(harness.transport.requests).toHaveLength(1)
    expect(harness.transport.requests[0].ruleId).toBe("embed-text-local")
    const sent = extractEmbeddingInputs(harness.transport.requests[0].payload)[0] ?? ""
    expect(sent.length).toBeLessThanOrEqual(8192 * 4)
    expect(harness.spy.callReqs[0].inputs.approxInputTokens).toBe(8192)
  })

  it("truncates an oversized query in embedQueryVector to the row limit and preserves policy errors", async () => {
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    const transport = makeFakeEmbeddingTransport(256)
    const meter = createUsageMeter({ store: createMemoryUsageStore(), clock: CLOCK, idGen: createNodeIdGen(CLOCK) })
    const baseGateway = createGateway({
      table,
      transport,
      meter,
      hasher: nodeHasher,
      clock: CLOCK,
      idGen: createNodeIdGen(CLOCK),
      role: "web",
    })
    const spy = spyGateway(baseGateway)
    const embedCache = makeMemoryEmbedCache()

    const hugeQuery = `revenue outlook ${"details ".repeat(6_000)}` // ~48,016 chars > 8,192 tokens
    const vec = await embedQueryVector({
      deps: { gateway: spy.gateway, usageMeter: meter, embedCache, hasher: nodeHasher, privacyLevel: "no_train" },
      principal: PRINCIPAL,
      text: hugeQuery,
      dims: 256,
      requestId: "req-huge-q",
    })
    expect(vec).toHaveLength(256)
    expect(transport.requests).toHaveLength(1)
    const sent = extractEmbeddingInputs(transport.requests[0].payload)[0] ?? ""
    expect(sent.startsWith("revenue outlook")).toBe(true)
    expect(sent.length).toBeLessThanOrEqual(8191 * 4)
    expect(spy.callReqs[0].inputs.approxInputTokens).toBe(8191)

    // Repeat query hits cache with zero new transport calls
    const cachedVec = await embedQueryVector({
      deps: { gateway: spy.gateway, usageMeter: meter, embedCache, hasher: nodeHasher, privacyLevel: "no_train" },
      principal: PRINCIPAL,
      text: hugeQuery,
      dims: 256,
      requestId: "req-huge-q-2",
    })
    expect(cachedVec).toHaveLength(256)
    expect(transport.requests).toHaveLength(1)

    // Genuine policy error (no local embed row) must still throw RouteError
    const stageMap = Object.fromEntries(TASKS.map((t) => [t, { stage: "exempt" as const, reason: "test" }]))
    const cloudOnlyTable = validateRuleTable({
      rawTable: {
        schemaVersion: "cs.routes/1",
        date: "2026-12-26",
        rules: [
          {
            id: "embed-cloud-only",
            task: "embed.text",
            when: { capabilities: ["embeddings"], tokensBelow: 8192 },
            model: "openai/text-embedding-3-small",
            fallbacks: [],
            provider: { order: ["OpenAI"], allowFallbacks: false, dataCollection: "deny", zdr: true },
            params: { temperature: 0, maxOutputTokens: 1, dimensions: 256 },
            costCeilingUsd: 0.002,
            validated: false,
          },
        ],
      },
      catalog: {
        date: "2026-12-26",
        models: [
          {
            id: "openai/text-embedding-3-small",
            providers: ["OpenAI"],
            capabilities: ["embeddings"],
            contextLength: 8192,
            zdr: true,
            dims: 1536,
          },
        ],
      },
      prices: { date: "2026-12-26", models: {} },
      stageMap,
      runSummaries: {},
      hasher: nodeHasher,
      mode: "runtime",
    })
    const cloudGateway = createGateway({
      table: cloudOnlyTable,
      transport,
      meter,
      hasher: nodeHasher,
      clock: CLOCK,
      idGen: createNodeIdGen(CLOCK),
      role: "web",
    })
    await expect(
      embedQueryVector({
        deps: { gateway: cloudGateway, usageMeter: meter, embedCache, hasher: nodeHasher, privacyLevel: "local_only" },
        principal: PRINCIPAL,
        text: hugeQuery,
        dims: 256,
        requestId: "req-policy-fail",
      }),
    ).rejects.toThrow(RouteError)
  })

  it("preserves route table tokensBelow semantics and exposes maxInputTokens on RouteDecision", () => {
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    expect(() =>
      route(table, {
        workspaceId: WS,
        task: "embed.text",
        inputs: { approxInputTokens: 8192 },
        constraints: { privacy: "no_train", maxCostUsd: 1 },
        jobId: null,
      }),
    ).toThrow(RouteError)

    const cloud = route(table, {
      workspaceId: WS,
      task: "embed.text",
      inputs: { approxInputTokens: 8191 },
      constraints: { privacy: "no_train", maxCostUsd: 1 },
      jobId: null,
    })
    expect(cloud.ruleId).toBe("embed-text-v1")
    expect(cloud.maxInputTokens).toBe(8191)

    const local = route(table, {
      workspaceId: WS,
      task: "embed.text",
      inputs: { approxInputTokens: 8192 },
      constraints: { privacy: "local_only", maxCostUsd: 0 },
      jobId: null,
    })
    expect(local.ruleId).toBe("embed-text-local")
    expect(local.maxInputTokens).toBe(8192)
  })

  it("handles surrogate pairs, empty inputs, and missing maxInputTokens cleanly", async () => {
    expect(estimateInputTokens("")).toBe(1)
    expect(truncateToTokenLimit("abc", 1)).toBe("abc")
    // 3 ASCII chars + 2-code-unit emoji at index 3..4; maxChars=4 must not split the surrogate pair
    expect(truncateToTokenLimit("aaa😀bbb", 1)).toBe("aaa")

    const harness = createIndexHarness({ rows: [] })
    let emptyActiveIdx: SearchIndex = harness.idx
    const emptyBatch = await embedBatchTexts({
      deps: {
        store: {} as IndexCatalogStore,
        indexFactory: {
          getActiveIndex: () => emptyActiveIdx,
          openGeneration: () => Promise.resolve(harness.idx),
          setActiveIndex: (next) => {
            emptyActiveIdx = next
          },
        },
        embedCache: harness.embedCache,
        gateway: harness.spy.gateway,
        usageMeter: harness.meter,
        leases: { acquire: () => Promise.resolve(null), renew: () => Promise.resolve(false), release: () => Promise.resolve() },
        clock: CLOCK,
        hasher: nodeHasher,
        batchSize: 64,
        vectorStoreEnabled: true,
        indexImagesEnabled: false,
        privacyLevel: "no_train",
        getLocalPrincipal: () => Promise.resolve(PRINCIPAL),
      },
      scope: SCOPE,
      documentVersionId: DV,
      rows: [],
      dims: 256,
    })
    expect(emptyBatch).toEqual({ vectors: [], cacheHits: 0 })
    expect(harness.spy.routeReqs).toHaveLength(0)

    const emptyRoute = prepareEmbedTextRoute({
      gateway: harness.spy.gateway,
      workspaceId: WS,
      privacy: "no_train",
      maxCostUsd: 1,
      texts: [],
    })
    expect(emptyRoute.texts).toEqual([])
    expect(emptyRoute.routeReq.inputs.approxInputTokens).toBe(1)

    // Stub gateway without maxInputTokens rethrows RouteError instead of looping
    const stubGateway: Gateway = {
      route(req) {
        if ((req.inputs.approxInputTokens ?? 0) > 10) throw new RouteError("policy", "too large")
        return {
          tableVersion: "t1",
          rowVersion: "a".repeat(64),
          ruleId: "r1",
          task: req.task,
          model: "m1",
          fallbacks: [],
          provider: { order: ["OpenAI"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
          params: { temperature: 0, maxOutputTokens: 1 },
          costCeilingUsd: 0.001,
        }
      },
      call: () => Promise.reject(new Error("unused")),
    }
    expect(() =>
      prepareEmbedTextRoute({
        gateway: stubGateway,
        workspaceId: WS,
        privacy: "no_train",
        maxCostUsd: 1,
        texts: ["x".repeat(100)],
      }),
    ).toThrow(RouteError)
  })
})
