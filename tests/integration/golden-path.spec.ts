import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../core/compose"
import { loadConfig } from "../../core/config/load"
import type { Id } from "../../core/domain/ids"
import type { ReleasedAnswer } from "../../core/domain/answer/release"
import { createV1Dispatcher } from "../../http/dispatch"
import { V1_ROUTES } from "../../http/routes"
import { buildMcpToolRegistry, invokeMcpTool } from "../../mcp/tools"
import { requirePoppler } from "../helpers/require-poppler"
import {
  TEST_TOKEN,
  authHeaders,
  createSimpleStage1Transport,
  drainWorkerJobs,
  makeStage1OkOutcome,
  uploadPdfViaHttp,
} from "./ingest/helpers"
import { VECTOR_CHART, VECTOR_CHART_BBOX, vectorChartPdf } from "../fixtures/stage2/pdfs"
import { spanningHeaderTablePdf, SPANNING_TABLE_BBOX } from "../fixtures/stage2/pdfs"
import { modelOutcome } from "./stage2/helpers"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, queryDb } from "./stage2/helpers"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

const CHART_RECORDING = JSON.parse(
  readFileSync(
    path.resolve(process.cwd(), "tests/fixtures/recordings/stage1/chart-and-table.json"),
    "utf8",
  ),
) as { readonly items: readonly Record<string, unknown>[] }

describe("golden-path", () => {
  it("golden path: an ask about the published figure releases a verified sentence citing its crop", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env({ fixtureDirs:["routes-stage2","routes-answer"] })
    ctx.onTestFinished(env.cleanup)
    const recordings = JSON.parse(readFileSync(path.resolve("tests/fixtures/stage2/recordings/header-spans.json"),"utf8")) as Record<string,unknown>
    const {transport} = createStage2Transport({
      stage1:()=>[{kind:"table",title:"Revenue",title_printed:true,summary:"Revenue by region",key_figures:[],box_2d:boxFor(SPANNING_TABLE_BBOX)}],
      byTask:{
        "extract.table.cells":()=>modelOutcome(recordings["spanning-table"]),
        "answer.plan":()=>modelOutcome({requested:[],nextQuery:null}),
        "answer.write":()=>{
          const [iv] = queryDb<{id:string;version:string}>(env,"select id,document_version_id as version from item_version where status='live'")
          return modelOutcome({sentences:[{kind:"numeric",sentenceId:"north",entity:"North",metric:"North",period:"2023 Q1",
            ref:{documentVersionId:iv.version,itemVersionId:iv.id,cellId:"r2c1"},value:10.1,unit:{kind:"currency",currency:"USD",scale:"million"},hedged:false}]})
        },
      },
    })
    const container = composeStage2(env,{gatewayTransport:transport})
    ctx.onTestFinished(()=>container.close())
    await uploadPdfViaHttp({ container,filename:"revenue.pdf",bytes:spanningHeaderTablePdf(),idempotencyKey:"ask-golden-upload-01" })
    await drainWorkerJobs(container)
    const dispatch = createV1Dispatcher({routes:V1_ROUTES,container,port:"3000",getLocalToken:()=>TEST_TOKEN})
    const res = await dispatch(new Request("http://127.0.0.1:3000/v1/asks",{method:"POST",headers:authHeaders({
      "content-type":"application/json","idempotency-key":"ask-golden-create-01"}),body:JSON.stringify({question:"Revenue"})}))
    expect(res.status).toBe(202)
    const {id} = await res.json() as {id:string}
    await drainWorkerJobs(container)
    const view = await (await dispatch(new Request(`http://127.0.0.1:3000/v1/asks/${id}`,{headers:authHeaders()}))).json() as {answer:ReleasedAnswer}
    expect(view.answer).toMatchObject({state:"answered",sentences:[{refs:[{cellId:"r2c1"}]}]})
    expect(view.answer.sentences[0].text).toContain("$10.1 million")
    const [source] = queryDb<{item_id:string}>(env,"select item_id from item_version where id=?",view.answer.sentences[0].refs[0].itemVersionId)
    const crop = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${source.item_id}/crop`,{headers:authHeaders()}))
    expect(crop.status).toBe(200)
    expect(crop.headers.get("content-type")).toMatch(/^image\//)
  })

  it("golden path: an uploaded PDF is ingested and published with its items readable by id", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-golden-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = new Uint8Array(
      readFileSync(path.resolve(process.cwd(), "tests/fixtures/chart.pdf")),
    )
    const transport = createSimpleStage1Transport(() => makeStage1OkOutcome(CHART_RECORDING.items))
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      gatewayTransport: transport,
    })

    try {
      const up = await uploadPdfViaHttp({
        container,
        filename: "chart.pdf",
        bytes: pdfBytes,
        idempotencyKey: "golden-m3-000000001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      let itemId: Id<"itm">
      let itemVersionId: Id<"itv">
      try {
        const doc = db
          .prepare("select id, published_version_id from document limit 1")
          .get() as { id: string; published_version_id: string | null }
        expect(doc.published_version_id).toBeTruthy()

        const item = db
          .prepare("select id, item_id, title, crop_sha256, status from item_version where status = 'live' order by ordinal asc limit 1")
          .get() as { id: Id<"itv">; item_id: Id<"itm">; title: string; crop_sha256: string | null; status: string }
        expect(item.title).toBe("Synthetic Quarterly Growth")
        expect(item.crop_sha256).toBeTruthy()
        itemId = item.item_id
        itemVersionId = item.id
      } finally {
        db.close()
      }

      const principal = await container.localPrincipal.getLocalPrincipal()
      const itemsSvc = (container.services as {
        readonly items?: {
          resolveItem(p: unknown, id: Id<"itm">): Promise<{ readonly itemId: string; readonly itemVersionId: string; readonly title: string } | null>
          resolveVersion(p: unknown, id: Id<"itv">): Promise<{ readonly itemId: string; readonly itemVersionId: string; readonly supersededBy: string | null } | null>
        }
      }).items
      expect(itemsSvc).toBeDefined()
      const byItem = await itemsSvc?.resolveItem(principal, itemId)
      expect(byItem?.itemVersionId).toBe(itemVersionId)
      expect(byItem?.title).toBe("Synthetic Quarterly Growth")

      const byVersion = await itemsSvc?.resolveVersion(principal, itemVersionId)
      expect(byVersion?.itemId).toBe(itemId)
      expect(byVersion?.supersededBy).toBeNull()
    } finally {
      await container.close()
    }
  })

  it("golden path: a published PDF's key figure is found by keyword search", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-golden-m4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = new Uint8Array(
      readFileSync(path.resolve(process.cwd(), "tests/fixtures/chart.pdf")),
    )
    const transport = createSimpleStage1Transport((req) => {
      if (req.payload.kind === "embeddings") {
        const inputs = Array.isArray(req.payload.input) ? req.payload.input : [req.payload.input]
        return {
          kind: "ok",
          payload: { embeddings: inputs.map(() => Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))) },
          actualModel: req.model,
          actualProvider: "OpenAI",
          inputTokens: 10,
          outputTokens: 0,
          providerCostUsd: 0.0001,
          latencyMs: 5,
        }
      }
      return makeStage1OkOutcome(CHART_RECORDING.items)
    })
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      gatewayTransport: transport,
    })

    try {
      const up = await uploadPdfViaHttp({
        container,
        filename: "chart.pdf",
        bytes: pdfBytes,
        idempotencyKey: "golden-m4-000000001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const principal = await container.localPrincipal.getLocalPrincipal()
      const searchSvc = container.services.search
      expect(searchSvc).toBeDefined()
      if (!searchSvc) throw new Error("search service missing")
      const searchRes = await searchSvc.search(
        principal,
        { q: "Synthetic Quarterly Growth", mode: "keyword", limit: 10 },
        { requestId: "golden-m4-search" },
      )
      expect(searchRes.data.length).toBeGreaterThan(0)
      expect(searchRes.data[0].title).toBe("Synthetic Quarterly Growth")
    } finally {
      await container.close()
    }
  })

  it("golden path: MCP finds the published item, trash hides it, restore recovers it, and purge removes it", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-golden-m5-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = new Uint8Array(
      readFileSync(path.resolve(process.cwd(), "tests/fixtures/chart.pdf")),
    )
    const transport = createSimpleStage1Transport((req) => {
      if (req.payload.kind === "embeddings") {
        const inputs = Array.isArray(req.payload.input) ? req.payload.input : [req.payload.input]
        return {
          kind: "ok",
          payload: { embeddings: inputs.map(() => Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0))) },
          actualModel: req.model,
          actualProvider: "OpenAI",
          inputTokens: 10,
          outputTokens: 0,
          providerCostUsd: 0.0001,
          latencyMs: 5,
        }
      }
      return makeStage1OkOutcome(CHART_RECORDING.items)
    })
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      gatewayTransport: transport,
    })

    try {
      const up = await uploadPdfViaHttp({
        container,
        filename: "chart.pdf",
        bytes: pdfBytes,
        idempotencyKey: "golden-m5-000000001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const principal = await container.localPrincipal.getLocalPrincipal()
      const tools = buildMcpToolRegistry(V1_ROUTES)
      const mcpFound = await invokeMcpTool({
        tools,
        name: "search_items",
        args: { q: "Synthetic Quarterly Growth", mode: "keyword" },
        principal,
        services: container.services,
        sseHub: container.sseHub,
        requestId: "golden-m5-mcp",
      })
      const hits = (mcpFound.data as { data: { documentId: Id<"doc"> }[] }).data
      expect(hits.length).toBeGreaterThan(0)
      const docId = hits[0].documentId

      // Trash hides the item from search
      const trashed = await must(container.services.deletion).trashDocument(principal, docId, {
        requestId: "golden-m5-trash",
      })
      expect(trashed).not.toBeNull()
      const afterTrash = await must(container.services.search).search(
        principal,
        { q: "Synthetic Quarterly Growth", mode: "keyword" },
        { requestId: "golden-m5-search-trash" },
      )
      expect(afterTrash.data).toEqual([])

      // Restore re-enqueues indexing and makes it searchable again
      const restored = await must(container.services.deletion).restoreDocument(principal, docId, {
        requestId: "golden-m5-restore",
      })
      expect(restored.status).toBe("restored")
      await drainWorkerJobs(container)
      const afterRestore = await must(container.services.search).search(
        principal,
        { q: "Synthetic Quarterly Growth", mode: "keyword" },
        { requestId: "golden-m5-search-restore" },
      )
      expect(afterRestore.data.length).toBeGreaterThan(0)

      // Purge removes the document and compacts cleanly
      const purgeRes = await must(container.services.deletion).purgeDocument({
        workspaceId: principal.workspaceId,
        documentId: docId,
        ownerId: "golden-m5:purge",
        deletedBy: principal.userId,
      })
      expect(purgeRes.tombstoneId).toMatch(/^tmb_/)
      const afterPurge = await must(container.services.documents).getDocument(principal, docId)
      expect(afterPurge).toBeNull()
    } finally {
      await container.close()
    }
  })

  it("golden path: an uploaded vector-chart PDF publishes observations with provenance", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    ctx.onTestFinished(env.cleanup)
    const { transport, calls } = createStage2Transport({
      stage1: () => [{ kind: "chart", title: VECTOR_CHART.title, title_printed: true, summary: "Two series", key_figures: [], box_2d: boxFor(VECTOR_CHART_BBOX) }],
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "vector.pdf", bytes: vectorChartPdf(), idempotencyKey: "w12-golden-00000001" })
      await drainWorkerJobs(container)
    } finally {
      await container.close()
    }

    expect(calls.map((c) => c.task)).toEqual(["extract.page.detect"])
    const [item] = queryDb<{ method: string; badge: string; state: string }>(env, `
      select iv.extraction_method as method, iv.provenance_badge as badge, dv.state as state
        from item_version iv join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id`)
    expect(item).toMatchObject({ method: "M1", state: "published" })
    const obs = queryDb<{ y: number; method: string; status: string; error_basis: string; error_abs: number }>(env,
      "select y_num as y, method, status, error_basis, error_abs from observation order by series_id, x_ord")
    expect(obs.map((o) => o.y)).toEqual(VECTOR_CHART.series.flatMap((s) => s.values.map((v) => expect.closeTo(v, 6) as unknown as number)))
    for (const o of obs) {
      expect(o).toMatchObject({ method: "vector_path", status: "interpolated", error_basis: "calibration_residual" })
      expect(o.error_abs).toBeGreaterThanOrEqual(0)
    }
  })

  it("golden path: the published vector chart's /data, /plotly and crop answer with the stage-2 observations", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    ctx.onTestFinished(env.cleanup)
    const { transport } = createStage2Transport({
      stage1: () => [{ kind: "chart", title: VECTOR_CHART.title, title_printed: true, summary: "Two series", key_figures: [], box_2d: boxFor(VECTOR_CHART_BBOX) }],
    })
    const container = composeStage2(env, { gatewayTransport: transport })
    try {
      await uploadPdfViaHttp({ container, filename: "vector.pdf", bytes: vectorChartPdf(), idempotencyKey: "w13-golden-00000001" })
      await drainWorkerJobs(container)
      const [row] = queryDb<{ item_id: string }>(env, "select item_id from item_version where kind = 'chart' and status = 'live'")
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const get = (suffix: string) => dispatch(new Request(`http://127.0.0.1:3000/v1/items/${row.item_id}${suffix}`, { method: "GET", headers: authHeaders() }))

      const data = await get("/data")
      expect(data.status).toBe(200)
      const body = (await data.json()) as { kind: string; chart: { series: { observations: { y: number | null; status: string }[] }[] } | null }
      expect(body.kind).toBe("chart")
      const ys = body.chart?.series.flatMap((s) => s.observations.map((o) => o.y))
      expect(ys).toEqual(VECTOR_CHART.series.flatMap((s) => s.values.map((v) => expect.closeTo(v, 6) as unknown as number)))
      expect(body.chart?.series.flatMap((s) => s.observations).every((o) => o.status === "interpolated")).toBe(true)

      const plotly = await get("/plotly")
      expect(plotly.status).toBe(200)
      const fig = (await plotly.json()) as { approximate: boolean; redraw: { data: unknown[] } | null; redrawReason: string | null }
      expect(fig.approximate).toBe(true)
      expect(fig.redraw?.data).toHaveLength(VECTOR_CHART.series.length)

      const crop = await get("/crop")
      expect(crop.status).toBe(200)
      expect(crop.headers.get("content-type")).toMatch(/^image\//)
      expect((await crop.arrayBuffer()).byteLength).toBeGreaterThan(0)
    } finally {
      await container.close()
    }
  })
})
