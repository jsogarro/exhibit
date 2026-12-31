import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createIndexService } from "../../../core/application/index/jobs"
import type { IndexableItemRow, IndexCatalogStore, IndexStateUpdate } from "../../../core/application/index/types"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"
import type { EmbedCache } from "../../../core/application/ports/embed-cache"
import type { Gateway, UsageMeter } from "../../../core/application/ports/gateway"
import type { LeaseStore } from "../../../core/application/ports/lease"
import type { RouteDecision, RouteRequest } from "../../../core/domain/ai/route"
import type { Id } from "../../../core/domain/ids"

const WS = "ws_01J00000000000000000000001" as Id<"ws">
const USR = "usr_01J00000000000000000000001" as Id<"usr">
const DOC = "doc_01J00000000000000000000001" as Id<"doc">
const DV = "dv_01J00000000000000000000001" as Id<"dv">
const ITM = "itm_01J00000000000000000000001" as Id<"itm">
const ITV1 = "itv_01J00000000000000000000001" as Id<"itv">
const ITV2 = "itv_01J00000000000000000000002" as Id<"itv">
const SCOPE: WorkspaceScope = { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-edge" }
const PRINCIPAL: LocalUserPrincipal = { kind: "user", userId: USR, workspaceId: WS, role: "owner", via: "local" }

const SAMPLE_ROWS: readonly IndexableItemRow[] = [
  { itemVersionId: ITV1, itemId: ITM, workspaceId: WS, documentId: DOC, documentVersionId: DV, kind: "chart", title: "A", caption: "", seriesNames: "", axisLabels: "", headers: "", cells: "", summary: "s", pageContext: "", searchText: "text a" },
  { itemVersionId: ITV2, itemId: ITM, workspaceId: WS, documentId: DOC, documentVersionId: DV, kind: "table", title: "B", caption: "", seriesNames: "", axisLabels: "", headers: "", cells: "", summary: "s", pageContext: "", searchText: "text b" },
]

function makeDecision(task: RouteDecision["task"]): RouteDecision {
  return {
    tableVersion: "t1", rowVersion: "a".repeat(64), ruleId: "r1", task, model: "m1", fallbacks: [],
    provider: { order: [], allowFallbacks: false, dataCollection: "deny", zdr: false, local: false },
    params: { temperature: 0, maxOutputTokens: 16 }, costCeilingUsd: 0.001,
  }
}

function makeDeps(opts: {
  readonly vectorStoreEnabled?: boolean
  readonly indexImagesEnabled?: boolean
  readonly leaseAcquired?: boolean
  readonly meterAllow?: boolean
  readonly rawResponse?: unknown
  readonly emptyRows?: boolean
}) {
  const idx = createFakeSearchIndex({ corpusId: "c1", generation: 1, dims: 2, modelFingerprint: "fp" })
  const stateUpdates: IndexStateUpdate[] = []
  const store: IndexCatalogStore = {
    getCorpusId: () => Promise.resolve("c1"),
    listVersionItemsBatch: ({ afterId, limit }) => {
      if (opts.emptyRows) return Promise.resolve([])
      const filtered = afterId ? SAMPLE_ROWS.filter((r) => r.itemVersionId > afterId) : [...SAMPLE_ROWS]
      return Promise.resolve(filtered.slice(0, limit))
    },
    listLiveItemsBatch: () => Promise.resolve([]),
    listVersionItemIds: () => Promise.resolve(opts.emptyRows ? [] : [ITV1]),
    listLiveItemIds: () => Promise.resolve([]),
    getItemsByIds: () => Promise.resolve([]),
    upsertIndexState: (u) => { stateUpdates.push(u); return Promise.resolve() },
    ensureActiveGeneration: (p) => Promise.resolve({ ...p, generation: 1, state: "active" }),
    createBuildingGeneration: (p) => Promise.resolve({ ...p, state: "building" }),
    switchActiveGeneration: () => Promise.resolve(),
    getRollbackRetentionInfo: () => Promise.resolve(null),
    reconcileCorpusStats: () => Promise.resolve(),
  }
  const embedCache: EmbedCache = {
    get: () => Promise.resolve(null),
    put: () => Promise.resolve(true),
    recordOwner: () => Promise.resolve(),
    putWithOwner: () => Promise.resolve(),
    listOwners: () => Promise.resolve([]),
  }
  const gateway: Gateway = {
    route: (req: RouteRequest) => makeDecision(req.task),
    call: async <T>(req: RouteRequest, _p: unknown, parse: (raw: unknown) => T) => await Promise.resolve({
      value: parse(opts.rawResponse ?? { embeddings: [[1, 0]] }),
      decision: makeDecision(req.task),
      actualModel: "m1", actualProvider: "p1", costMicros: 1, latencyMs: 1, inputTokens: 1, outputTokens: 1,
    }),
  } as unknown as Gateway
  const usageMeter: UsageMeter = {
    reserve: () => Promise.resolve(opts.meterAllow === false ? { ok: false, reason: "cap" } : { ok: true, reservation: { id: "res_1", workspaceId: WS, userId: USR, task: "embed.text", estimateMicros: 100 } }),
    settle: () => Promise.resolve(),
    release: () => Promise.resolve(),
    summary: () => Promise.resolve({ dayMicros: 0, monthMicros: 0, byTask: {} }),
  } as unknown as UsageMeter
  const leases: LeaseStore = {
    acquire: () => Promise.resolve(opts.leaseAcquired === false ? null : { name: "x", ownerId: "o", epoch: 1, expiresAt: "" }),
    renew: () => Promise.resolve(true),
    release: () => Promise.resolve(),
  }
  let activeIdx = idx
  const service = createIndexService({
    store,
    indexFactory: { getActiveIndex: () => activeIdx, openGeneration: () => Promise.resolve(idx), setActiveIndex: (next) => { activeIdx = next as typeof idx } },
    embedCache, gateway, usageMeter, leases,
    clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
    hasher: { sha256: (s) => (typeof s === "string" ? s : Buffer.from(s).toString("hex")) },
    batchSize: 1,
    vectorStoreEnabled: opts.vectorStoreEnabled ?? true,
    indexImagesEnabled: opts.indexImagesEnabled ?? false,
    privacyLevel: "no_train",
    getLocalPrincipal: () => Promise.resolve(PRINCIPAL),
  })
  return { service, stateUpdates }
}

describe("index jobs edge branches", () => {
  it("handles disabled vector store, empty retire, held rebuild lease, and vector cancellation", async () => {
    const disabled = makeDeps({ vectorStoreEnabled: false, emptyRows: true, leaseAcquired: false })
    expect((await disabled.service.indexKeywordForVersion(SCOPE, DV)).indexed).toBe(0)
    expect((await disabled.service.indexVectorsForVersion(SCOPE, DV)).vectorState).toBe("disabled")
    expect((await disabled.service.retireVersionDocs(SCOPE, DV)).deleted).toBe(0)
    await expect(disabled.service.rebuildGeneration(SCOPE)).rejects.toThrow("lease already held")

    const cancelable = makeDeps({ rawResponse: { embeddings: [[1, 0]] } })
    const ac = new AbortController()
    const vecCancel = await cancelable.service.indexVectorsForVersion(SCOPE, DV, {
      signal: ac.signal,
      onAfterBatch: () => { ac.abort() },
    })
    expect(vecCancel.canceled).toBe(true)
    expect(vecCancel.embedded).toBe(1)
  })

  it("handles image embed success/budget-deny and malformed embeddings responses", async () => {
    const imgOk = makeDeps({ indexImagesEnabled: true })
    expect((await imgOk.service.indexImagesForVersion(SCOPE, DV)).imageState).toBe("ready")

    const imgDenied = makeDeps({ indexImagesEnabled: true, meterAllow: false })
    expect((await imgDenied.service.indexImagesForVersion(SCOPE, DV)).imageState).toBe("failed")

    const vecDenied = makeDeps({ meterAllow: false })
    expect((await vecDenied.service.indexVectorsForVersion(SCOPE, DV)).vectorState).toBe("failed")

    const badPayload = makeDeps({ rawResponse: "bad" })
    expect((await badPayload.service.indexVectorsForVersion(SCOPE, DV)).vectorState).toBe("failed")

    const wrongCount = makeDeps({ rawResponse: { embeddings: [[1, 0], [0, 1]] } })
    expect((await wrongCount.service.indexVectorsForVersion(SCOPE, DV)).vectorState).toBe("failed")

    const wrongDims = makeDeps({ rawResponse: { embeddings: [[1, 0, 0]] } })
    expect((await wrongDims.service.indexVectorsForVersion(SCOPE, DV)).vectorState).toBe("failed")
  })
})
