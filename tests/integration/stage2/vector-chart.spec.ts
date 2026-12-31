import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { createPathVReader } from "../../../core/adapters/extraction-path-v"
import { createPopplerGridTableExtractor } from "../../../core/adapters/extraction-table-poppler-grid"
import { createPopplerPdfProcessor } from "../../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner } from "../../../core/adapters/pdf-poppler/sandbox"
import { createStage2Extractor } from "../../../core/application/extraction/stage2/extract-item"
import { loadStage2Prompts } from "../../../core/application/extraction/stage2/prompts"
import { loadExtractionSelection } from "../../../core/application/extraction/stage2/selection"
import type { Gateway } from "../../../core/application/ports/gateway"
import type { CanonicalItem } from "../../../core/domain/canonical/page.schema"
import type { Id } from "../../../core/domain/ids"
import { VECTOR_CHART, VECTOR_CHART_BBOX, vectorChartPdf } from "../../fixtures/stage2/pdfs"
import { createFixtureConfigDir, type FixtureConfigHandle } from "../../helpers/fixture-config"
import { requirePoppler } from "../../helpers/require-poppler"

const FIXTURES = path.join(import.meta.dirname, "../../fixtures")
let dir = ""
let cfg: FixtureConfigHandle
const gatewayCalls: string[] = []
// Path V reads the vector paths; any model call here is a failure.
const noModelGateway: Gateway = {
  route: (req) => {
    gatewayCalls.push(`route:${req.task}`)
    throw new Error("Path V made a model route")
  },
  call: (req) => {
    gatewayCalls.push(`call:${req.task}`)
    return Promise.reject(new Error("Path V made a model call"))
  },
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cs-stage2-vector-"))
  cfg = createFixtureConfigDir({ fixtureDirs: [path.join(FIXTURES, "routes-stage2")] })
  mkdirSync(path.join(cfg.configDir, "extraction"), { recursive: true })
  copyFileSync(path.join(FIXTURES, "stage2/selection.json"), path.join(cfg.configDir, "extraction/selection.json"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  cfg.cleanup()
})

let seriesSeq = 10
function extractor() {
  const sandbox = createPosixSandboxRunner()
  const pdf = createPopplerPdfProcessor({ sandbox })
  return createStage2Extractor({
    selection: loadExtractionSelection(cfg.configDir),
    prompts: loadStage2Prompts(cfg.configDir),
    gateway: noModelGateway,
    privacyLevel: "no_train",
    tables: createPopplerGridTableExtractor({ pdf }),
    pathV: createPathVReader({ sandbox, pdf }),
    pdf,
    nextSeriesId: () => `ser_01ARZ3NDEKTSV4RRFFQ69G5F${String(seriesSeq++)}` as Id<"ser">,
    minCalibCharts: 10,
  })
}

const STAGE1_ITEM: CanonicalItem = {
  itemId: "itm_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  itemVersionId: "itv_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  pageNo: 1, ordinal: 0, kind: "chart", bbox: VECTOR_CHART_BBOX, title: VECTOR_CHART.title, titlePrinted: true,
  summary: "Output growth by series", searchText: VECTOR_CHART.title, footnotes: [], cropIsPageFallback: false,
  extractionMethod: "stage1-vlm", extractionStatus: "figures_only", injectionSuspect: false, warnings: [],
}

async function run(tickLabels: boolean): Promise<CanonicalItem> {
  const pdfPath = path.join(dir, `vector-${String(tickLabels)}.pdf`)
  writeFileSync(pdfPath, vectorChartPdf({ tickLabels }))
  return extractor().extractItem({
    workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV", jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    pdfPath, signal: new AbortController().signal, reserve: () => Promise.reject(new Error("Path V reserved budget")),
    loadCrop: () => Promise.resolve(null),
  }, STAGE1_ITEM)
}

describe("stage 2 vector charts (Path V)", () => {
  it("AC-62: a vector chart yields observations equal to the known values within the calibration residual, each with a status", async (ctx) => {
    if (!requirePoppler(ctx)) return
    gatewayCalls.length = 0
    const item = await run(true)
    expect(gatewayCalls).toEqual([])
    expect(item.extractionMethod).toBe("M1")
    expect(item.extractionStatus).toBe("complete")
    const chart = item.chart
    if (!chart) throw new Error("no chart")
    expect(chart).toMatchObject({ chartType: "line", extractionMethod: "vector_path" })
    const yAxis = chart.axes.find((a) => a.role === "y_left")
    expect(yAxis?.calibration?.nTicks).toBe(VECTOR_CHART.yTicks.length)
    expect(chart.series.map((s) => s.name)).toEqual(VECTOR_CHART.series.map((s) => s.name))
    for (const [i, s] of chart.series.entries()) {
      expect(s.observations.map((o) => o.x.label)).toEqual(VECTOR_CHART.xLabels)
      for (const [j, o] of s.observations.entries()) {
        expect(o.status).toBe("interpolated")
        expect(o.error_basis).toBe("calibration_residual")
        expect(o.prov).toMatchObject({ method: "vector_path" })
        expect(Math.abs((o.y ?? Number.NaN) - VECTOR_CHART.series[i].values[j])).toBeLessThanOrEqual((o.error_abs ?? 0) + 1e-9)
      }
    }
  })

  it("AC-62: removing the tick labels makes the axis and its observations unresolved with no values", async (ctx) => {
    if (!requirePoppler(ctx)) return
    gatewayCalls.length = 0
    const item = await run(false)
    expect(gatewayCalls).toEqual([])
    const chart = item.chart
    if (!chart) throw new Error("no chart")
    const yAxis = chart.axes.find((a) => a.role === "y_left")
    expect(yAxis?.calibration).toBeUndefined()
    expect(yAxis?.ticks).toEqual([])
    const obs = chart.series.flatMap((s) => s.observations)
    expect(obs.length).toBeGreaterThan(0)
    expect(obs.every((o) => o.status === "unresolved" && o.y === null && o.error_abs === null)).toBe(true)
    expect(item.extractionStatus).toBe("partial")
    expect(item.warnings.map((w) => w.reason)).toContain("axis_unresolved")
  })
})
