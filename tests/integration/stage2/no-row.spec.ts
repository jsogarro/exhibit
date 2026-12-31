import { afterEach, describe, expect, it } from "vitest"

import { RASTER_CHART_BBOX, SPANNING_TABLE_BBOX, rasterChartPdf, spanningHeaderTablePdf } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, queryDb, type Stage2Env } from "./helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

describe("stage 2 without route rows", () => {
  it("AC-59@M6: with no extract.* row, stage 2 fails policy before any call", async (ctx) => {
    if (!requirePoppler(ctx)) return
    // The shipped table has no extract.chart.series or extract.table.cells row before W12b.
    const env = await createStage2Env({ fixtureDirs: [] })
    envs.push(env)
    const items = [
      { kind: "chart", title: "Raster", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(RASTER_CHART_BBOX) },
      { kind: "table", title: "Spanning", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(SPANNING_TABLE_BBOX) },
    ]
    const { transport, calls } = createStage2Transport({ stage1: (_req, n) => [items[n]] })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      for (const [i, bytes] of [rasterChartPdf(), spanningHeaderTablePdf()].entries()) {
        await uploadPdfViaHttp({ container, filename: `n${String(i)}.pdf`, bytes, idempotencyKey: `stage2-no-row-0${String(i)}` })
        await drainWorkerJobs(container)
      }
    } finally {
      await container.close()
    }

    expect(calls.map((c) => c.task)).toEqual(["extract.page.detect", "extract.page.detect"])
    expect(queryDb(env, "select task from usage_reservation where task like 'extract.%' and task <> 'extract.page.detect'")).toEqual([])
    expect(queryDb<{ state: string }>(env, "select state from document_version").map((v) => v.state)).toEqual(["published", "published"])
    // The items keep stage 1's output, so a later run with route rows extracts them.
    expect(queryDb(env, "select extraction_method as method, extraction_status as status from item_version order by rowid"))
      .toEqual([{ method: "stage1-vlm", status: "figures_only" }, { method: "stage1-vlm", status: "figures_only" }])
  })
})
