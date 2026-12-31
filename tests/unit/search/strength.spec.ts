import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createSearchService, type SearchCatalogStore } from "../../../core/application/search/service"
import type { Id } from "../../../core/domain/ids"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import {
  classifyStrength,
  parseStrengthCalibration,
  shouldAbstain,
  validateStrengthCalibration,
} from "../../../core/domain/search/strength"
import { nodeHasher } from "../../../core/adapters/hash"

const ROOT = process.cwd()

describe("search strength calibration and abstention", () => {
  it("AC-45: local keyword search tries AND first and flags OR-fallback hits weak; with no strong hit on a non-browse query abstained is true", () => {
    const rawCal = JSON.parse(
      readFileSync(path.join(ROOT, "eval/calibration/strength.placeholder.json"), "utf8"),
    ) as unknown
    const cal = parseStrengthCalibration(rawCal)

    const strongAndHit = classifyStrength(
      {
        bm25Rank: 1,
        bm25NormScore: 0.9,
        vectorCosine: null,
        armsAgreeing: false,
        rerankScore: null,
        matchedTitleOrCells: true,
        orFallbackOnly: false,
      },
      cal,
    )
    expect(strongAndHit).toBe("strong")

    const weakOrFallback = classifyStrength(
      {
        bm25Rank: 1,
        bm25NormScore: 0.9,
        vectorCosine: null,
        armsAgreeing: false,
        rerankScore: null,
        matchedTitleOrCells: true,
        orFallbackOnly: true,
      },
      cal,
    )
    expect(weakOrFallback).toBe("weak")

    expect(shouldAbstain([{ strength: "weak" }], false)).toBe(true)
    expect(shouldAbstain([], false)).toBe(true)
    expect(shouldAbstain([{ strength: "weak" }], true)).toBe(false)
    expect(shouldAbstain([{ strength: "strong" }, { strength: "weak" }], false)).toBe(false)
  })

  it("AC-45: [r7#10b] the calibration file records the rowVersion of each row it measured; CI fails when one differs and an edit to another row leaves it valid", () => {
    const rawCal = JSON.parse(
      readFileSync(path.join(ROOT, "eval/calibration/strength.placeholder.json"), "utf8"),
    ) as unknown
    const cal = parseStrengthCalibration(rawCal)
    expect(cal.placeholder).toBe(true)

    const shippedTable = loadRuleTableFromFs(path.join(ROOT, "config"))
    const validNow = validateStrengthCalibration(cal, shippedTable)
    expect(validNow.errors).toEqual([])
    expect(validNow.ok).toBe(true)

    // Load raw files to synthesize edits
    const rawTable = JSON.parse(
      readFileSync(path.join(ROOT, "config/routes/routes-2026-12-26.1.json"), "utf8"),
    ) as { readonly rules: readonly Record<string, unknown>[] } & Record<string, unknown>
    const catalog = JSON.parse(
      readFileSync(path.join(ROOT, "config/models/catalog-2026-12-26.json"), "utf8"),
    ) as unknown
    const prices = JSON.parse(
      readFileSync(path.join(ROOT, "config/prices-2026-12-26.json"), "utf8"),
    ) as unknown
    const stageMap = JSON.parse(
      readFileSync(path.join(ROOT, "config/stage-map.json"), "utf8"),
    ) as unknown

    // Editing an unmeasured row (e.g. extract-page-detect-v1) leaves calibration valid
    const editedUnmeasured = validateRuleTable({
      rawTable: {
        ...rawTable,
        rules: rawTable.rules.map((r) =>
          r.id === "extract-page-detect-v1" ? { ...r, costCeilingUsd: 0.03 } : r,
        ),
      },
      catalog,
      prices,
      stageMap,
      runSummaries: {},
      hasher: nodeHasher,
    })
    const stillValid = validateStrengthCalibration(cal, editedUnmeasured)
    expect(stillValid.errors).toEqual([])
    expect(stillValid.ok).toBe(true)

    // Editing a measured row (embed-text-v1) invalidates calibration
    const editedMeasured = validateRuleTable({
      rawTable: {
        ...rawTable,
        rules: rawTable.rules.map((r) =>
          r.id === "embed-text-v1" ? { ...r, costCeilingUsd: 0.004 } : r,
        ),
      },
      catalog,
      prices,
      stageMap,
      runSummaries: {},
      hasher: nodeHasher,
    })
    const staleEmbed = validateStrengthCalibration(cal, editedMeasured)
    expect(staleEmbed.ok).toBe(false)
    expect(staleEmbed.errors.join("\n")).toContain("embed-text-v1")

    // Editing rerank-v1 also invalidates calibration
    const editedRerank = validateRuleTable({
      rawTable: {
        ...rawTable,
        rules: rawTable.rules.map((r) =>
          r.id === "rerank-v1" ? { ...r, costCeilingUsd: 0.009 } : r,
        ),
      },
      catalog,
      prices,
      stageMap,
      runSummaries: {},
      hasher: nodeHasher,
    })
    const staleRerank = validateStrengthCalibration(cal, editedRerank)
    expect(staleRerank.ok).toBe(false)
    expect(staleRerank.errors.join("\n")).toContain("rerank-v1")

    // Confirm every embed.* / rerank row in shipped table is recorded with exact rowVersion
    for (const r of shippedTable.rules) {
      if (r.task.startsWith("embed.") || r.task === "rerank") {
        expect(cal.measuredRows[r.id]).toBe(r.rowVersion)
      }
    }
  })

  it("AC-45: similarTo excludes the seed and its family and returns only entitled items by text vector and structural similarity", async () => {
    const wsA = "ws_01J00000000000000000000001" as Id<"ws">
    const wsB = "ws_01J00000000000000000000002" as Id<"ws">
    const docA = "doc_01J00000000000000000000001" as Id<"doc">
    const docB = "doc_01J00000000000000000000002" as Id<"doc">
    const dvA = "dv_01J00000000000000000000001" as Id<"dv">
    const dvB = "dv_01J00000000000000000000002" as Id<"dv">
    const seedItm = "itm_01J00000000000000000000001" as Id<"itm">
    const famItm = "itm_01J00000000000000000000002" as Id<"itm">
    const peerItm = "itm_01J00000000000000000000003" as Id<"itm">
    const foreignItm = "itm_01J00000000000000000000004" as Id<"itm">
    const seedItv = "itv_01J00000000000000000000001" as Id<"itv">
    const famItv = "itv_01J00000000000000000000002" as Id<"itv">
    const peerItv = "itv_01J00000000000000000000003" as Id<"itv">
    const foreignItv = "itv_01J00000000000000000000004" as Id<"itv">

    const idx = createFakeSearchIndex({
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp",
    })
    await idx.ensure()
    const baseVec = new Float32Array([1, 0, 0, 0])
    await idx.upsert([
      { docId: seedItv, workspaceId: wsA, corpusId: idx.info.corpusId, documentId: docA, documentVersionId: dvA, itemId: seedItm, kind: "chart", title: "Household Debt Ratio", seriesNames: "Mortgage Auto", axisLabels: "Percent GDP", text: "Household Debt Ratio Mortgage Auto Percent GDP", vector: baseVec },
      { docId: famItv, workspaceId: wsA, corpusId: idx.info.corpusId, documentId: docA, documentVersionId: dvA, itemId: famItm, kind: "chart", title: "Household Debt Ratio 2024", seriesNames: "Mortgage Auto", axisLabels: "Percent GDP", text: "Household Debt Ratio 2024 Mortgage Auto Percent GDP", vector: baseVec },
      { docId: peerItv, workspaceId: wsA, corpusId: idx.info.corpusId, documentId: docA, documentVersionId: dvA, itemId: peerItm, kind: "chart", title: "Consumer Debt Service", seriesNames: "Mortgage Credit", axisLabels: "Percent Income", text: "Consumer Debt Service Mortgage Credit Percent Income", vector: new Float32Array([0.95, 0.31, 0, 0]) },
      { docId: foreignItv, workspaceId: wsB, corpusId: idx.info.corpusId, documentId: docB, documentVersionId: dvB, itemId: foreignItm, kind: "chart", title: "Household Debt Ratio Foreign", seriesNames: "Mortgage Auto", axisLabels: "Percent GDP", text: "Household Debt Ratio Foreign Mortgage Auto Percent GDP", vector: baseVec },
    ])

    const rawCal = JSON.parse(readFileSync(path.join(ROOT, "eval/calibration/strength.placeholder.json"), "utf8")) as unknown
    const cal = parseStrengthCalibration(rawCal)
    const liveMap = new Map<Id<"itv">, { itemId: Id<"itm">; title: string }>([
      [seedItv, { itemId: seedItm, title: "Household Debt Ratio" }],
      [famItv, { itemId: famItm, title: "Household Debt Ratio 2024" }],
      [peerItv, { itemId: peerItm, title: "Consumer Debt Service" }],
    ])

    const catalogStore: SearchCatalogStore = {
      hydrateLive(wsId, ids) {
        if (wsId !== wsA) return Promise.resolve({ items: [], dropped: ids.length })
        const items = ids.flatMap((id) => {
          const m = liveMap.get(id)
          if (!m) return []
          return [{
            itemVersionId: id,
            itemId: m.itemId,
            documentId: docA,
            documentVersionId: dvA,
            documentTitle: "Doc A",
            publisherName: null,
            seriesName: null,
            editionLabel: null,
            editionPeriod: null,
            pageNo: 1,
            ordinal: 0,
            kind: "chart" as const,
            title: m.title,
            caption: null,
            summary: "s",
            cropSha256: null,
            pageImageSha256: null,
            status: "live" as const,
            vectorState: "ready" as const,
          }]
        })
        return Promise.resolve({ items, dropped: ids.length - items.length })
      },
      facetCounts: () => Promise.resolve({ kinds: { chart: 3, table: 0 }, documents: [{ id: docA, title: "Doc A", count: 3 }], publishers: [], series: [], editions: [] }),
      getCoverage: () => Promise.resolve({ keywordReady: 1, vectorReady: 1, total: 1 }),
      listSuggestions: () => Promise.resolve([]),
      browseLiveItems: () => Promise.resolve({ items: [], nextCursorId: null }),
      getSimilarSeed: (wsId, id) =>
        Promise.resolve(
          wsId === wsA && id === seedItv
            ? {
                itemVersionId: seedItv,
                itemId: seedItm,
                structuralText: "Household Debt Ratio Mortgage Auto Percent GDP",
                vector: baseVec,
              }
            : null,
        ),
      getFamilyItemIds: (wsId, itemId) =>
        Promise.resolve(wsId === wsA && itemId === seedItm ? [seedItm, famItm] : []),
    }

    const svc = createSearchService({
      getActiveIndex: () => idx,
      catalog: catalogStore,
      calibration: cal,
      cursorSigner: { sign: (p) => `s_${p.slice(0, 4)}`, verify: (p, s) => s === `s_${p.slice(0, 4)}` },
      aliases: {},
    })

    const res = await svc.search(
      { kind: "user", userId: "usr_01J00000000000000000000001", workspaceId: wsA, role: "owner", via: "local" },
      { similarTo: seedItv, mode: "hybrid", limit: 10 },
      { requestId: "req-sim" },
    )
    const ids = res.data.map((d) => d.itemVersionId)
    expect(ids).toEqual([peerItv])
    expect(ids).not.toContain(seedItv)
    expect(ids).not.toContain(famItv)
    expect(ids).not.toContain(foreignItv)
  })
})
