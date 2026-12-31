import { readFileSync } from "node:fs"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { scanCanaryResidue } from "../../../core/application/deletion/canary-scan"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { SPANNING_TABLE_BBOX, SPANNING_TABLE_ROWS, VECTOR_CHART_BBOX, buildPdf, spanningTablePage, vectorChartPage } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { TEST_TOKEN, authHeaders, drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "../stage2/helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const CANARY_SERIES = "Qzcanaryseries"
const CANARY_CELL = "Qzcanarycell"
const STAGE2_TABLES = ["observation", "table_cell", "series", "chart", "data_table"] as const

const tableAndChartPdf = (): Uint8Array => buildPdf([
  vectorChartPage({ names: [CANARY_SERIES, "Beta"] }),
  spanningTablePage(SPANNING_TABLE_ROWS.map((r, i) => (i === 0 ? [CANARY_CELL, ...r.slice(1)] : r))),
])

describe("purge/stage2-canary", () => {
  it("AC-36: a canary document ingested through stage 2 leaves no observation, table_cell, series, chart or data_table row and no canary byte after purge", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const spans = (JSON.parse(readFileSync(path.join(import.meta.dirname, "../../fixtures/stage2/recordings/header-spans.json"), "utf8")) as Record<string, unknown>)["spanning-table"]
    const { transport } = createStage2Transport({
      stage1: (_req, n) => [n === 0
        ? { kind: "chart", title: "Chart", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(VECTOR_CHART_BBOX) }
        : { kind: "table", title: "Table", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(SPANNING_TABLE_BBOX) }],
      byTask: { "extract.table.cells": () => modelOutcome(spans) },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "canary.pdf", bytes: tableAndChartPdf(), idempotencyKey: "w12-canary-00000001" })
      await drainWorkerJobs(container)
      for (const table of STAGE2_TABLES) expect(queryDb(env, `select 1 from ${table} limit 1`), table).toHaveLength(1)
      expect(queryDb(env, "select 1 from series where name = ?", CANARY_SERIES)).toHaveLength(1)
      expect(queryDb(env, "select 1 from table_cell where text = ?", CANARY_CELL)).toHaveLength(1)

      const [doc] = queryDb<{ id: string }>(env, "select id from document")
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const del = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${doc.id}?purge=true`, { method: "DELETE", headers: authHeaders() }))
      expect(del.status).toBe(202)
      await drainWorkerJobs(container)
    } finally {
      await container.close()
    }

    for (const table of STAGE2_TABLES) expect(queryDb(env, `select 1 from ${table}`), table).toEqual([])
    const scan = scanCanaryResidue({ dataRoot: env.dir, needles: [CANARY_SERIES, CANARY_CELL], ignoreFiles: [path.join(env.dir, "tombstones.jsonl")] })
    expect(scan.hits).toEqual([])
  })
})
