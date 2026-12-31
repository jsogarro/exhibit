import { afterEach, describe, expect, it } from "vitest"

import type { Id } from "../../../core/domain/ids"
import { RASTER_CHART_BBOX, VECTOR_CHART, VECTOR_CHART_BBOX, buildPdf, rasterChartPage, vectorChartPage } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "./helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const CHART = (box: { x: number; y: number; w: number; h: number }) =>
  [{ kind: "chart", title: "Chart", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(box) }]
const TEXT_PAGE = (edition: string) => ({ texts: [{ x: 72, y: 700, text: `Edition ${edition} notes` }] })
const LINE_ARGS = { title: "Raster", xAxis: { label: "Year" }, yAxis: { label: "Index" }, series: [{ name: "Delta", x: [2021, 2022], y: [1, 2] }] }

const liveObservations = (env: Stage2Env, dv: string) => queryDb<{ y: number }>(env, `
  select o.y_num as y from observation o join series s on s.workspace_id = o.workspace_id and s.id = o.series_id
    join item_version iv on iv.workspace_id = s.workspace_id and iv.id = s.item_version_id
   where iv.document_version_id = ? and iv.status = 'live' order by s.ordinal, o.x_ord`, dv)

describe("stage 2 reuse", () => {
  it("AC-62: an unchanged page with a stage-1-only artifact reuses stage 1 and runs only stage 2", async (ctx) => {
    if (!requirePoppler(ctx)) return
    // The first ingest has no extract.* row, so its cached page artifacts are stage-1 only.
    const stage1Only = await createStage2Env({ fixtureDirs: [], selection: false })
    envs.push(stage1Only)
    const env = await createStage2Env()
    envs.push(env)
    const { transport, calls } = createStage2Transport({ stage1: (_req, n) => (n === 0 ? CHART(VECTOR_CHART_BBOX) : []) })

    const first = composeStage2({ ...env, configDir: stage1Only.configDir }, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container: first, filename: "e1.pdf", bytes: buildPdf([vectorChartPage(), TEXT_PAGE("1")]), idempotencyKey: "stage2-reuse-e1-01" })
      await drainWorkerJobs(first)
    } finally {
      await first.close()
    }
    const [v1] = queryDb<{ id: string }>(env, "select id from document_version")
    expect(liveObservations(env, v1.id)).toEqual([])
    expect(calls).toHaveLength(2)

    const second = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container: second, filename: "e2.pdf", bytes: buildPdf([vectorChartPage(), TEXT_PAGE("2")]), idempotencyKey: "stage2-reuse-e2-01" })
      await drainWorkerJobs(second)
    } finally {
      await second.close()
    }
    // Only the changed page 2 goes to stage 1; page 1's chart is reused and extracted by stage 2.
    expect(calls.map((c) => c.task)).toEqual(["extract.page.detect", "extract.page.detect", "extract.page.detect"])
    const [v2] = queryDb<{ id: string; state: string }>(env, "select id, state from document_version where id <> ?", v1.id)
    expect(v2.state).toBe("published")
    expect(liveObservations(env, v2.id)).toHaveLength(VECTOR_CHART.series.length * VECTOR_CHART.xLabels.length)
  })

  it("AC-62: a targeted retry re-runs stage 2 only on the named pages", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const { transport, calls } = createStage2Transport({
      stage1: (_req, n) => CHART(n === 0 ? VECTOR_CHART_BBOX : RASTER_CHART_BBOX),
      byTask: {
        "extract.chart.series": () => modelOutcome({ calls: [{ name: "plot_line", arguments: LINE_ARGS }] }),
        "extract.check.second": () => modelOutcome({ shape: "line", seriesCount: 1, yMin: 1, yMax: 2 }),
      },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "two.pdf", bytes: buildPdf([vectorChartPage(), rasterChartPage()]), idempotencyKey: "stage2-retry-0001" })
      await drainWorkerJobs(container)
      const [dv] = queryDb<{ id: Id<"dv">; document_id: Id<"doc"> }>(env, "select id, document_id from document_version")
      const before = queryDb<{ id: string; page_no: number }>(env, "select id, page_no from item_version where status = 'live' order by page_no")
      const callsBefore = calls.length

      const principal = await container.localPrincipal.getLocalPrincipal()
      const versions = (container.services as { readonly versions: { retry(p: unknown, i: { documentId: Id<"doc">; versionId: Id<"dv">; pages?: readonly number[] }, c: { requestId: string }): Promise<unknown> } }).versions
      await versions.retry(principal, { documentId: dv.document_id, versionId: dv.id, pages: [2] }, { requestId: "req-stage2-retry" })
      await drainWorkerJobs(container)

      expect(calls.slice(callsBefore).map((c) => c.task)).toEqual(["extract.page.detect", "extract.chart.series", "extract.check.second"])
      const after = queryDb<{ id: string; page_no: number }>(env, "select id, page_no from item_version where status = 'live' order by page_no")
      expect(after[0]).toEqual(before[0])
      expect(after[1].page_no).toBe(2)
      expect(after[1].id).not.toBe(before[1].id)
      expect(liveObservations(env, dv.id)).toHaveLength(VECTOR_CHART.series.length * VECTOR_CHART.xLabels.length + LINE_ARGS.series[0].x.length)
    } finally {
      await container.close()
    }
  })
})
