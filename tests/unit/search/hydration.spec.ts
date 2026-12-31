import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createSearchService, type SearchCatalogStore } from "../../../core/application/search/service"
import type { Id } from "../../../core/domain/ids"
import { parseStrengthCalibration } from "../../../core/domain/search/strength"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { readFileSync } from "node:fs"
import * as path from "node:path"

const WS = "ws_01J00000000000000000000001" as Id<"ws">
const USR = "usr_01J00000000000000000000001" as Id<"usr">
const DOC = "doc_01J00000000000000000000001" as Id<"doc">
const DV = "dv_01J00000000000000000000001" as Id<"dv">
const PRINCIPAL: LocalUserPrincipal = { kind: "user", userId: USR, workspaceId: WS, role: "owner", via: "local" }

function makeItv(n: number): Id<"itv"> {
  return `itv_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"itv">
}
function makeItm(n: number): Id<"itm"> {
  return `itm_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"itm">
}

const CAL = parseStrengthCalibration(
  JSON.parse(readFileSync(path.join(process.cwd(), "eval/calibration/strength.placeholder.json"), "utf8")),
)
const SIGNER = {
  sign: (p: string) => `sig_${p.slice(0, 8)}`,
  verify: (p: string, s: string) => s === `sig_${p.slice(0, 8)}`,
}

describe("search hydration replenishment and staleness", () => {
  it("AC-43: with 90 % of a page dropped, the service replenishes and returns the requested count, reporting droppedRatio", async () => {
    const idx = createFakeSearchIndex({ corpusId: "cor_01J00000000000000000000001", generation: 1, dims: 4, modelFingerprint: "fp" })
    await idx.ensure()
    // Seed 50 matching docs, only every 10th is live (90% dropped per candidate slice -> 5 live total)
    const liveIds = new Set<Id<"itv">>()
    const docs = Array.from({ length: 50 }, (_, i) => {
      const id = makeItv(i + 1)
      if ((i + 1) % 10 === 0) liveIds.add(id)
      return {
        docId: id,
        workspaceId: WS,
        corpusId: idx.info.corpusId,
        documentId: DOC,
        documentVersionId: DV,
        itemId: makeItm(i + 1),
        kind: "chart" as const,
        title: `Revenue Growth ${String(i + 1)}`,
        text: "revenue growth metric quarterly",
      }
    })
    await idx.upsert(docs)

    const catalogStore: SearchCatalogStore = {
      hydrateLive(_wsId, ids) {
        const items = ids
          .filter((id) => liveIds.has(id))
          .map((id) => ({
            itemVersionId: id,
            itemId: makeItm(Number(id.slice(-4))),
            documentId: DOC,
            documentVersionId: DV,
            documentTitle: "Annual Report",
            publisherName: null,
            seriesName: null,
            editionLabel: null,
            editionPeriod: null,
            pageNo: 1,
            ordinal: 0,
            kind: "chart" as const,
            title: `Live ${id}`,
            caption: null,
            summary: "summary",
            cropSha256: null,
            pageImageSha256: null,
            status: "live" as const,
            vectorState: "ready" as const,
          }))
        return Promise.resolve({ items, dropped: ids.length - items.length })
      },
      facetCounts: () => Promise.resolve({ kinds: { chart: 5, table: 0 }, documents: [{ id: DOC, title: "Annual Report", count: 5 }], publishers: [], series: [], editions: [] }),
      getCoverage: () => Promise.resolve({ keywordReady: 1, vectorReady: 1, total: 1 }),
      listSuggestions: () => Promise.resolve([]),
      browseLiveItems: () => Promise.resolve({ items: [], nextCursorId: null }),
      getSimilarSeed: () => Promise.resolve(null),
      getFamilyItemIds: () => Promise.resolve([]),
    }

    const svc = createSearchService({
      getActiveIndex: () => idx,
      catalog: catalogStore,
      calibration: CAL,
      cursorSigner: SIGNER,
      aliases: {},
    })

    const res = await svc.search(PRINCIPAL, { q: "revenue", mode: "keyword", limit: 3 }, { requestId: "req-1" })
    expect(res.data).toHaveLength(3)
    expect(res.meta.droppedRatio).toBeGreaterThan(0.5)
    expect(res.meta.degraded).toBe(true)
    expect(res.meta.degradedReason).toBe("index_stale")
  })

  it("AC-43: a post-replenishment drop ratio above 0.5 sets degradedReason index_stale", async () => {
    const idx = createFakeSearchIndex({ corpusId: "cor_01J00000000000000000000001", generation: 1, dims: 4, modelFingerprint: "fp" })
    await idx.ensure()
    // 10 indexed docs, only 2 live (80% dropped -> > 0.5)
    const liveIds = new Set<Id<"itv">>([makeItv(1), makeItv(2)])
    await idx.upsert(
      Array.from({ length: 10 }, (_, i) => ({
        docId: makeItv(i + 1),
        workspaceId: WS,
        corpusId: idx.info.corpusId,
        documentId: DOC,
        documentVersionId: DV,
        itemId: makeItm(i + 1),
        kind: "table" as const,
        title: `Capital Table ${String(i + 1)}`,
        text: "capital adequacy ratio",
      })),
    )

    const catalogStore: SearchCatalogStore = {
      hydrateLive(_wsId, ids) {
        const items = ids
          .filter((id) => liveIds.has(id))
          .map((id) => ({
            itemVersionId: id,
            itemId: makeItm(Number(id.slice(-4))),
            documentId: DOC,
            documentVersionId: DV,
            documentTitle: "Report",
            publisherName: null,
            seriesName: null,
            editionLabel: null,
            editionPeriod: null,
            pageNo: 1,
            ordinal: 0,
            kind: "table" as const,
            title: `Live ${id}`,
            caption: null,
            summary: "summary",
            cropSha256: null,
            pageImageSha256: null,
            status: "live" as const,
            vectorState: "ready" as const,
          }))
        return Promise.resolve({ items, dropped: ids.length - items.length })
      },
      facetCounts: () => Promise.resolve({ kinds: { chart: 0, table: 2 }, documents: [{ id: DOC, title: "Report", count: 2 }], publishers: [], series: [], editions: [] }),
      getCoverage: () => Promise.resolve({ keywordReady: 1, vectorReady: 1, total: 1 }),
      listSuggestions: () => Promise.resolve([]),
      browseLiveItems: () => Promise.resolve({ items: [], nextCursorId: null }),
      getSimilarSeed: () => Promise.resolve(null),
      getFamilyItemIds: () => Promise.resolve([]),
    }

    const svc = createSearchService({
      getActiveIndex: () => idx,
      catalog: catalogStore,
      calibration: CAL,
      cursorSigner: SIGNER,
      aliases: {},
    })

    const res = await svc.search(PRINCIPAL, { q: "capital", mode: "keyword", limit: 10 }, { requestId: "req-2" })
    expect(res.data).toHaveLength(2)
    expect(res.meta.droppedRatio).toBeGreaterThan(0.5)
    expect(res.meta.degraded).toBe(true)
    expect(res.meta.degradedReason).toBe("index_stale")

    // When round 0 drops 2 of 2 (100%) but replenishment finds 8 live items (post-replenishment drop = 2/10 = 0.2 <= 0.5),
    // degradedReason MUST NOT be index_stale!
    const mostlyLiveIds = new Set<Id<"itv">>(Array.from({ length: 8 }, (_, i) => makeItv(i + 3)))
    const healthyCatalog: SearchCatalogStore = {
      ...catalogStore,
      hydrateLive(_wsId, ids) {
        const items = ids
          .filter((id) => mostlyLiveIds.has(id))
          .map((id) => ({
            itemVersionId: id,
            itemId: makeItm(Number(id.slice(-4))),
            documentId: DOC,
            documentVersionId: DV,
            documentTitle: "Report",
            publisherName: null,
            seriesName: null,
            editionLabel: null,
            editionPeriod: null,
            pageNo: 1,
            ordinal: 0,
            kind: "table" as const,
            title: `Live ${id}`,
            caption: null,
            summary: "summary",
            cropSha256: null,
            pageImageSha256: null,
            status: "live" as const,
            vectorState: "ready" as const,
          }))
        return Promise.resolve({ items, dropped: ids.length - items.length })
      },
    }
    const healthySvc = createSearchService({
      getActiveIndex: () => idx,
      catalog: healthyCatalog,
      calibration: CAL,
      cursorSigner: SIGNER,
      aliases: {},
    })
    const resHealthy = await healthySvc.search(PRINCIPAL, { q: "capital", mode: "keyword", limit: 2 }, { requestId: "req-3" })
    expect(resHealthy.data).toHaveLength(2)
    expect(resHealthy.meta.droppedRatio).toBeLessThanOrEqual(0.5)
    expect(resHealthy.meta.degradedReason).toBeNull()
  })
})
