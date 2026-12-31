import { afterEach, describe, expect, it } from "vitest"

import { RASTER_CHART_BBOX, VECTOR_CHART, VECTOR_CHART_BBOX, rasterChartPdf, vectorChartPdf } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "./helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const PLOTLY = { data: [{ type: "scatter", x: [1, 2], y: [3, 4] }], layout: {} }

describe("stage 2 before publish", () => {
  it("AC-62: an ingested vector-chart PDF has its observations in the published version, and a stage-2 failure leaves the item with a crop and a redraw reason", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const { transport, calls } = createStage2Transport({
      stage1: (_req, n) => [{
        kind: "chart", title: "Output growth", title_printed: true, summary: "Two series", key_figures: [],
        box_2d: boxFor(n === 0 ? VECTOR_CHART_BBOX : RASTER_CHART_BBOX),
      }],
      byTask: { "extract.chart.series": () => modelOutcome({ calls: [{ name: "plot_line", arguments: PLOTLY }] }) },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "vector.pdf", bytes: vectorChartPdf(), idempotencyKey: "w12-before-00000001" })
      await drainWorkerJobs(container)
      await uploadPdfViaHttp({ container, filename: "raster.pdf", bytes: rasterChartPdf(), idempotencyKey: "w12-before-00000002" })
      await drainWorkerJobs(container)
    } finally {
      await container.close()
    }

    const versions = queryDb<{ id: string; state: string }>(env, "select id, state from document_version order by created_at, id")
    expect(versions.map((v) => v.state)).toEqual(["published", "published"])

    const obs = queryDb<{ series: string; x: string; y: number | null; status: string }>(env, `
      select s.name as series, o.x_label as x, o.y_num as y, o.status as status
        from observation o join series s on s.workspace_id = o.workspace_id and s.id = o.series_id
        join item_version iv on iv.workspace_id = s.workspace_id and iv.id = s.item_version_id
       where iv.status = 'live' order by s.ordinal, o.x_ord`)
    expect(obs.map((o) => [o.series, o.x, o.status])).toEqual(
      VECTOR_CHART.series.flatMap((s) => VECTOR_CHART.xLabels.map((x) => [s.name, x, "interpolated"])),
    )
    for (const [i, o] of obs.entries()) {
      const s = VECTOR_CHART.series[Math.floor(i / VECTOR_CHART.xLabels.length)]
      expect(o.y).toBeCloseTo(s.values[i % VECTOR_CHART.xLabels.length], 6)
    }

    const failed = queryDb<{ crop: string | null; method: string; status: string; flags: string }>(env, `
      select iv.crop_sha256 as crop, iv.extraction_method as method, iv.extraction_status as status, iv.flags_json as flags
        from item_version iv join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       where dv.id = ?`, versions[1].id)
    expect(failed).toHaveLength(1)
    expect(failed[0].crop).toMatch(/^[0-9a-f]{64}$/)
    expect(failed[0]).toMatchObject({ method: "path-i", status: "figures_only" })
    expect((JSON.parse(failed[0].flags) as { warnings: { reason: string }[] }).warnings.map((w) => w.reason)).toContain("invalid_tool_input")
    expect(queryDb(env, "select 1 from chart where item_version_id in (select id from item_version where document_version_id = ?)", versions[1].id)).toEqual([])
    // one call and one retry for the raster chart; none for the vector chart
    expect(calls.filter((c) => c.task === "extract.chart.series")).toHaveLength(2)
  })
})
