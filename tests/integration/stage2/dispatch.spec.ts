import { readFileSync } from "node:fs"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { RASTER_CHART_BBOX, VECTOR_BAR_CHART, VECTOR_CHART_BBOX, rasterChartPdf, vectorBarChartPdf, vectorChartPdf } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "./helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const FIXTURES = path.join(import.meta.dirname, "../../fixtures")
const ROUTES = JSON.parse(readFileSync(path.join(FIXTURES, "routes-stage2/routes-2026-12-28.1.json"), "utf8")) as {
  rules: { id: string; task: string; model: string; costCeilingUsd: number; when: { chartKind?: string[] } }[]
}
const SELECTION = JSON.parse(readFileSync(path.join(FIXTURES, "stage2/selection.json"), "utf8")) as {
  charts: Record<string, { method: string; model: string | null }>
}
const ruleFor = (chartKind: string | null) =>
  ROUTES.rules.find((r) => r.task === "extract.chart.series" && (chartKind ? r.when.chartKind?.includes(chartKind) : !r.when.chartKind))

const RASTER_ARGS = {
  title: "Raster picture",
  xAxis: { label: "Year" },
  yAxis: { label: "Index" },
  series: [{ name: "Delta", x: [2021, 2022, 2023], y: [1, 2, 3] }],
}

describe("stage 2 dispatch", () => {
  it("AC-97: production stage 2 dispatches each shape to the method and model selection.json names", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const boxes = [VECTOR_CHART_BBOX, VECTOR_CHART_BBOX, RASTER_CHART_BBOX]
    const { transport, calls } = createStage2Transport({
      stage1: (_req, n) => [{ kind: "chart", title: `Chart ${String(n)}`, title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(boxes[n]) }],
      byTask: {
        "extract.chart.series": (req) => req.model === SELECTION.charts.bar.model
          ? modelOutcome({ calls: [{ name: "plot_bar", arguments: { series: [{ name: "Gamma (model)" }] } }] }, { model: req.model })
          : modelOutcome({ calls: [{ name: "plot_line", arguments: RASTER_ARGS }] }, { model: req.model }),
        "extract.check.second": (req) => modelOutcome({ shape: "line", seriesCount: 1, yMin: 1, yMax: 3 }, { model: req.model }),
      },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      for (const [i, bytes] of [vectorChartPdf(), vectorBarChartPdf(), rasterChartPdf()].entries()) {
        await uploadPdfViaHttp({ container, filename: `c${String(i)}.pdf`, bytes, idempotencyKey: `stage2-dispatch-0${String(i)}` })
        await drainWorkerJobs(container)
      }
    } finally {
      await container.close()
    }

    const items = queryDb<{ method: string; chart_type: string | null }>(env, `
      select iv.extraction_method as method, c.chart_type as chart_type
        from item_version iv join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
        left join chart c on c.workspace_id = iv.workspace_id and c.item_version_id = iv.id
       order by dv.created_at, dv.id`)
    expect(items).toEqual([
      { method: SELECTION.charts.line.method, chart_type: "line" },
      { method: SELECTION.charts.bar.method, chart_type: "bar" },
      { method: SELECTION.charts.default.method, chart_type: "line" },
    ])

    const seriesCalls = calls.filter((c) => c.task === "extract.chart.series")
    expect(seriesCalls.map((c) => c.model)).toEqual([SELECTION.charts.bar.model, SELECTION.charts.default.model])

    const ledger = queryDb<{ rule_id: string; model_requested: string; model_actual: string }>(env,
      "select rule_id, model_requested, model_actual from usage_ledger where task = 'extract.chart.series' order by created_at, id")
    expect(ledger).toEqual([
      { rule_id: ruleFor("bar")?.id, model_requested: SELECTION.charts.bar.model, model_actual: SELECTION.charts.bar.model },
      { rule_id: ruleFor(null)?.id, model_requested: SELECTION.charts.default.model, model_actual: SELECTION.charts.default.model },
    ])
    const reservations = queryDb<{ micros: number }>(env, "select micros from usage_reservation where task = 'extract.chart.series' order by created_at, id")
    expect(reservations.map((r) => r.micros)).toEqual([ruleFor("bar"), ruleFor(null)].map((r) => Math.round((r?.costCeilingUsd ?? 0) * 1e6)))

    const series = queryDb<{ name: string; method: string; call_id: string | null }>(env, `
      select s.name as name, o.method as method, o.call_id as call_id
        from series s join observation o on o.workspace_id = s.workspace_id and o.series_id = s.id
       where o.x_ord = 0 order by s.rowid`)
    expect(series).toEqual([
      { name: "Alpha", method: "vector_path", call_id: null },
      { name: "Beta", method: "vector_path", call_id: null },
      { name: "Gamma (model)", method: "vector_path", call_id: null },
      { name: "Delta", method: "vlm", call_id: expect.stringMatching(/\S/) as unknown as string },
    ])
    expect(VECTOR_BAR_CHART.name).not.toBe("Gamma (model)")

    // A model estimate carries the shape's error_abs from the run summary the row's gate.run names (path-i.line = 15.4).
    const estimates = queryDb<{ error_abs: number | null; error_basis: string | null }>(env,
      "select distinct error_abs, error_basis from observation where method = 'vlm'")
    expect(estimates).toEqual([{ error_abs: 15.4, error_basis: "model_estimate" }])
  })
})
