import { describe, expect, it } from "vitest"

import { createStage2Extractor, STAGE1_PENDING_METHOD } from "../../../core/application/extraction/stage2/extract-item"
import { GatewayError, type Gateway } from "../../../core/application/ports/gateway"
import type { CanonicalItem } from "../../../core/domain/canonical/page.schema"
import type { Id } from "../../../core/domain/ids"

const BASE_ITEM: CanonicalItem = {
  itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"itm">,
  itemVersionId: "itv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"itv">,
  pageNo: 1,
  ordinal: 0,
  kind: "chart",
  bbox: { x: 0.1, y: 0.2, w: 0.7, h: 0.4 },
  title: "Chart 1. Output growth",
  titlePrinted: true,
  caption: "Source: Synthetic Report",
  parentFigureTitle: null,
  panelLabel: null,
  summary: "Synthetic chart summary",
  searchText: "Chart 1. Output growth",
  cropSha256: "a".repeat(64),
  cropIsPageFallback: false,
  extractionMethod: STAGE1_PENDING_METHOD,
  extractionStatus: "figures_only",
  footnotes: [],
  injectionSuspect: false,
  warnings: [],
}

const cell = (text: string) => ({ text, box: { x: 0, y: 0, w: 0.1, h: 0.05 } })

function makeExtractor(gatewayCall: Gateway["call"]) {
  const gateway: Gateway = {
    route: (req) => ({
      tableVersion: "t1",
      ruleId: "rule-1",
      rowVersion: "r1",
      task: req.task,
      model: "google/gemini-2.5-flash-lite",
      fallbacks: [],
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
      params: { temperature: 0, maxOutputTokens: 1024 },
      costCeilingUsd: 0.02,
      validated: false,
    }),
    call: gatewayCall,
  }

  return createStage2Extractor({
    selection: {
      schemaVersion: "cs.extraction-selection/1",
      record: "eval/runs/test.json",
      promptShas: {},
      schemaShas: {},
      charts: {
        default: { method: "path-i", model: "google/gemini-2.5-flash-lite" },
      },
      tables: { method: "poppler-grid", verdict: "poppler-grid-vlm" },
    },
    prompts: {
      chartHelperCall: { text: "chart", sha256: "1".repeat(64) },
      checkSecond: { text: "check", sha256: "2".repeat(64) },
      tableHeaders: { text: "table", sha256: "3".repeat(64) },
    },
    gateway,
    privacyLevel: "no_train",
    tables: {
      extract: async ({ assignHeaders }) => {
        await assignHeaders({ rows: [[cell("Region"), cell("2024")], [cell("North"), cell("10.1")]], caption: [], nCols: 2 })
        return { status: "complete", table: null, warnings: [] }
      },
    },
    pathV: { read: () => Promise.resolve({ ok: false, reason: "no_vector_data" }) },
    pdf: { extractPageWordBoxes: () => Promise.resolve([]) },
    nextSeriesId: () => "ser_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ser">,
    minCalibCharts: 10,
  })
}

const ITEM_CTX = {
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ws">,
  jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"job">,
  pdfPath: "/tmp/unused.pdf",
  signal: new AbortController().signal,
  reserve: () =>
    Promise.resolve({
      id: "rsv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"rsv">,
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ws">,
      jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"job">,
      userId: null,
      apiKeyId: null,
      task: "extract.chart.series" as const,
      micros: 1_000,
      createdAt: "2026-12-30T00:00:00.000Z",
      expiresAt: "2026-12-30T00:10:00.000Z",
    }),
  loadCrop: () => Promise.resolve(new Uint8Array([0xff, 0xd8, 0xff, 0xd9])),
}

describe("stage2 structured extraction fallback", () => {
  it("preserves original crop and citation metadata and marks figures_only on structured extraction gateway failures", async () => {
    for (const code of ["provider_error", "schema_invalid", "gateway_timeout"] as const) {
      const extractor = makeExtractor(() => Promise.reject(new GatewayError(code, `failed with ${code}`)))

      const chartOut = await extractor.extractItem(ITEM_CTX, BASE_ITEM)
      expect(chartOut.cropSha256).toBe(BASE_ITEM.cropSha256)
      expect(chartOut.title).toBe(BASE_ITEM.title)
      expect(chartOut.caption).toBe(BASE_ITEM.caption)
      expect(chartOut.pageNo).toBe(BASE_ITEM.pageNo)
      expect(chartOut.extractionStatus).toBe("figures_only")
      expect(chartOut.provenanceBadge).toBe("unresolved")
      expect(chartOut.chart).toBeUndefined()
      expect(chartOut.warnings.some((w) => w.reason === code)).toBe(true)

      const tableItem: CanonicalItem = { ...BASE_ITEM, kind: "table", title: "Table 1. Revenue by region", pageNo: 2 }
      const tableOut = await extractor.extractItem(ITEM_CTX, tableItem)
      expect(tableOut.cropSha256).toBe(BASE_ITEM.cropSha256)
      expect(tableOut.title).toBe("Table 1. Revenue by region")
      expect(tableOut.extractionStatus).toBe("figures_only")
      expect(tableOut.provenanceBadge).toBe("unresolved")
      expect(tableOut.table).toBeUndefined()
      expect(tableOut.warnings.some((w) => w.reason === code)).toBe(true)
    }
  })

  it("still propagates canceled gateway errors without swallowing them", async () => {
    const extractor = makeExtractor(() => Promise.reject(new GatewayError("canceled", "aborted")))
    await expect(extractor.extractItem(ITEM_CTX, BASE_ITEM)).rejects.toMatchObject({ code: "canceled" })
  })
})
