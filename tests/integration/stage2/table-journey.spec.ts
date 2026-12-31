import { readFileSync } from "node:fs"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { SPANNING_TABLE_BBOX, spanningHeaderTablePdf } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { TEST_TOKEN, authHeaders, drainWorkerJobs, uploadPdfViaHttp } from "../ingest/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "./helpers"

const envs: Stage2Env[] = []
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup()
})

const SPANS = (JSON.parse(readFileSync(path.join(import.meta.dirname, "../../fixtures/stage2/recordings/header-spans.json"), "utf8")) as Record<string, unknown>)["spanning-table"]

describe("stage 2 table journey", () => {
  it("AC-62: an uploaded table PDF publishes table_cell values that keyword search finds", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const { transport } = createStage2Transport({
      stage1: () => [{ kind: "table", title: "Regional balances", title_printed: true, summary: "Balances by region", key_figures: [], box_2d: boxFor(SPANNING_TABLE_BBOX) }],
      byTask: { "extract.table.cells": () => modelOutcome(SPANS) },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "table.pdf", bytes: spanningHeaderTablePdf(), idempotencyKey: "stage2-table-journey-01" })
      await drainWorkerJobs(container)

      const cells = queryDb<{ text: string }>(env, "select text from table_cell where text in ('North', '13.4')")
      expect(cells.map((c) => c.text).toSorted()).toEqual(["13.4", "North"])

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const res = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=13.4", { method: "GET", headers: authHeaders() }))
      expect(res.status).toBe(200)
      const body = (await res.json()) as { data: { title: string | null; matchedOn: string[] }[] }
      expect(body.data).toHaveLength(1)
      expect(body.data[0]).toMatchObject({ title: "Regional balances" })
      expect(body.data[0].matchedOn).toContain("cells")
    } finally {
      await container.close()
    }
  })

  it("AC-79: the uploaded table PDF's /data and its CSV and TSV exports carry the published table_cell values", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    envs.push(env)
    const { transport } = createStage2Transport({
      stage1: () => [{ kind: "table", title: "Regional balances", title_printed: true, summary: "Balances by region", key_figures: [], box_2d: boxFor(SPANNING_TABLE_BBOX) }],
      byTask: { "extract.table.cells": () => modelOutcome(SPANS) },
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "table.pdf", bytes: spanningHeaderTablePdf(), idempotencyKey: "w13-table-journey-01" })
      await drainWorkerJobs(container)
      const [row] = queryDb<{ item_id: string }>(env, "select item_id from item_version where kind = 'table' and status = 'live'")
      const stored = queryDb<{ text: string }>(env, "select text from table_cell order by r, c").map((c) => c.text)
      expect(stored).toContain("13.4")

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const get = (suffix: string) => dispatch(new Request(`http://127.0.0.1:3000/v1/items/${row.item_id}${suffix}`, { method: "GET", headers: authHeaders() }))

      const data = await get("/data")
      expect(data.status).toBe(200)
      const body = (await data.json()) as { kind: string; table: { cells: { text: string }[] } | null }
      expect(body.kind).toBe("table")
      expect(body.table?.cells.map((c) => c.text)).toEqual(expect.arrayContaining(["North", "13.4"]))

      for (const [format, sep] of [["csv", ","], ["tsv", "\t"]] as const) {
        const res = await get(`/export?format=${format}`)
        expect(res.status).toBe(200)
        const lines = (await res.text()).split(/\r?\n/)
        expect(lines.some((l) => l.split(sep).includes("13.4"))).toBe(true)
        expect(lines.some((l) => l.split(sep).includes("North"))).toBe(true)
      }
    } finally {
      await container.close()
    }
  })
})
