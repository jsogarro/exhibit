import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import net, { type AddressInfo } from "node:net"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it, vi } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { GatewayError } from "../../../core/application/ports/gateway"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import {
  buildPdf,
  RASTER_CHART_BBOX,
  rasterChartPage,
  SPANNING_TABLE_BBOX,
  SPANNING_TABLE_ROWS,
  spanningTablePage,
  VECTOR_CHART,
  VECTOR_CHART_BBOX,
  vectorChartPage,
} from "../../fixtures/stage2/pdfs"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import { requirePoppler } from "../../helpers/require-poppler"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb, type Stage2Env } from "../stage2/helpers"
import { authHeaders, drainWorkerJobs, sha256Hex, TEST_TOKEN, uploadPdfViaHttp } from "./helpers"

const CLEANUPS: (() => void)[] = []

afterEach(() => {
  while (CLEANUPS.length > 0) {
    CLEANUPS.pop()?.()
  }
})

// Synthetic two-page N3 fixture:
// - Page 1: Chart 1. Output growth (vector line chart, Alpha [5, 12.5, 20, 27.5], Beta [25, 15, 10, 7.5], 2020..2023)
// - Page 2: Table 1. Revenue by region (spanning header table, North/South/West/Total across 2023 Q1/Q2 & 2024 Q1/Q2)
function buildN3TwoPageFixture(): Uint8Array {
  return buildPdf([vectorChartPage(), spanningTablePage()])
}

const TWO_PAGE_STAGE1 = (_req: unknown, idx: number): readonly Record<string, unknown>[] =>
  idx % 2 === 0
    ? [
        {
          kind: "chart",
          title: VECTOR_CHART.title,
          title_printed: true,
          summary: "Alpha and Beta output growth from 2020 to 2023",
          key_figures: ["5", "27.5"],
          box_2d: boxFor(VECTOR_CHART_BBOX),
        },
      ]
    : [
        {
          kind: "table",
          title: "Table 1. Revenue by region",
          title_printed: true,
          summary: "Regional quarterly revenue in millions of dollars",
          key_figures: ["10.1", "18.6"],
          box_2d: boxFor(SPANNING_TABLE_BBOX),
        },
      ]

const SPANNING_TABLE_HEADERS = (
  JSON.parse(
    readFileSync(path.join(import.meta.dirname, "../../fixtures/stage2/recordings/header-spans.json"), "utf8"),
  ) as Record<string, unknown>
)["spanning-table"]

async function startLoopbackReplayServer(): Promise<{
  readonly baseUrl: string
  readonly getRequestCount: () => number
  readonly close: () => Promise<void>
}> {
  let reqCount = 0
  let detectCalls = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      reqCount += 1
      const url = req.url ?? ""
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        readonly model?: string
        readonly input?: string | readonly string[]
        readonly response_format?: { readonly json_schema?: { readonly name?: string } }
      }
      if (url.endsWith("/embeddings")) {
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? "")]
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            model: body.model ?? "openai/text-embedding-3-small",
            data: inputs.map(() => ({ embedding: Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)) })),
            usage: { prompt_tokens: 10, cost: 0 },
          }),
        )
        return
      }
      const schemaName = body.response_format?.json_schema?.name
      let content: string
      if (schemaName === "table_header_spans") {
        content = JSON.stringify(SPANNING_TABLE_HEADERS)
      } else {
        const items = TWO_PAGE_STAGE1(null, detectCalls)
        detectCalls += 1
        content = JSON.stringify({ items })
      }
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          id: `replay-${String(reqCount)}`,
          model: body.model ?? "google/gemini-2.5-flash-lite",
          provider: "local",
          choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0 },
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    getRequestCount: () => reqCount,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }),
  }
}

function makeStage2SuccessTransport() {
  return createStage2Transport({
    stage1: TWO_PAGE_STAGE1,
    byTask: {
      "extract.table.cells": () => modelOutcome(SPANNING_TABLE_HEADERS, { costUsd: 0.001 }),
    },
  })
}

async function createIsolatedRoot(): Promise<{ readonly parentDir: string; readonly dataRoot: string }> {
  const parentDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-n3-sec-"))
  CLEANUPS.push(() => { if (existsSync(parentDir)) rmSync(parentDir, { recursive: true, force: true }) })
  const dataRoot = path.join(parentDir, "root")
  mkdirSync(dataRoot, { recursive: true })
  await prepareDataRoot(dataRoot, { clock: { now: () => new Date("2026-12-30T12:00:00.000Z") } })
  return { parentDir, dataRoot }
}

async function waitForRecoveryComplete(env: Stage2Env, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    const active = queryDb<{ c: number }>(env, "select count(*) as c from job where state in ('queued', 'leased')")[0].c
    const pub = queryDb<{ c: number }>(env, "select count(*) as c from document_version where state = 'published'")[0].c
    if (active === 0 && pub === 1) return
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe("N3 PDF ingestion, security, credentials, versioning, and recovery", () => {
  it("enforces upload security: rejects unauthorized, oversized, invalid-magic, and traversal filenames with zero writes outside root and zero model calls", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const { parentDir, dataRoot } = await createIsolatedRoot()
    const { transport, calls } = makeStage2SuccessTransport()
    const container = compose(
      loadConfig({ CS_DATA_ROOT: dataRoot, CS_MAX_UPLOAD_MB: "1" }).config,
      { role: "worker", gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    const pdf = buildN3TwoPageFixture()

    try {
      // 1. Unauthorized upload -> 401 before processing
      const unauth = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({ filename: "unauth.pdf", bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
        }),
      )
      expect(unauth.status).toBe(401)

      // 2. Oversized declared upload -> 413 payload_too_large before processing
      const oversized = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "huge.pdf", bytes: 2 * 1024 * 1024, sha256: "a".repeat(64) }),
        }),
      )
      expect(oversized.status).toBe(413)
      expect(((await oversized.json()) as { code: string }).code).toBe("payload_too_large")

      // 3. Traversal-like filenames & locators -> 400 invalid_parameter before any DB/disk write
      for (const badName of ["../escape.pdf", "..\\escape.pdf", "sub/escape.pdf", "/etc/passwd.pdf"]) {
        const res = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: badName, bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
          }),
        )
        expect(res.status).toBe(400)
        expect(((await res.json()) as { code: string }).code).toBe("invalid_parameter")
      }
      const badLocRes = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "ok.pdf", locator: "../../escape.pdf", bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
        }),
      )
      expect(badLocRes.status).toBe(400)

      // 4. Invalid-magic bytes -> 415 not_pdf with zero inbox files written
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
      const crBad = await dispatch(
        new Request("http://127.0.0.1:3000/v1/uploads", {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ filename: "fake.pdf", bytes: pngBytes.byteLength, sha256: sha256Hex(pngBytes) }),
        }),
      )
      expect(crBad.status).toBe(201)
      const badCreated = (await crBad.json()) as { id: string; uploadUrl: string }
      const putBad = await dispatch(
        new Request(`http://127.0.0.1:3000${badCreated.uploadUrl}`, {
          method: "PUT",
          headers: authHeaders({ "content-type": "application/pdf" }),
          body: Buffer.from(pngBytes),
        }),
      )
      expect(putBad.status).toBe(415)
      expect(((await putBad.json()) as { code: string }).code).toBe("not_pdf")

      // Assert zero writes outside isolated root, zero inbox files left, zero jobs, zero model calls
      expect(readdirSync(parentDir)).toEqual(["root"])
      const inboxDir = path.join(dataRoot, "inbox")
      expect(existsSync(inboxDir) ? readdirSync(inboxDir) : []).toEqual([])
      expect(calls).toEqual([])

      const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
      try {
        expect(db.prepare("select count(*) as c from document").get()).toEqual({ c: 0 })
        expect(db.prepare("select count(*) as c from job").get()).toEqual({ c: 0 })
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("missing credentials on default remote route makes zero remote requests, gives actionable guidance, and recovers via local loopback replay", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env: Stage2Env = await createStage2Env()
    CLEANUPS.push(env.cleanup)
    const pdf = buildN3TwoPageFixture()

    // 1. Default remote route (https://openrouter.ai/api/v1) with NO OPENROUTER_API_KEY
    const connectSpy = vi.spyOn(net.Socket.prototype, "connect")
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    let docId: string
    let versionId: string
    const unconfigured = composeStage2(env, {}, { CS_INGEST_AUTO_APPROVE_USD: "2" })
    try {
      const up = await uploadPdfViaHttp({
        container: unconfigured,
        filename: "n3-two-page.pdf",
        bytes: pdf,
        idempotencyKey: "n3-missing-cred-0001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(unconfigured)

      expect(connectSpy).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: unconfigured, getLocalToken: () => TEST_TOKEN })
      const docsBody = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string; readonly displayState: string }[]
      }
      expect(docsBody.data).toHaveLength(1)
      expect(docsBody.data[0].displayState).toBe("failed")
      docId = docsBody.data[0].id

      const jobsBody = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/jobs", { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly type: string; readonly state: string; readonly attempts: number; readonly error: { readonly code?: string; readonly message?: string } | null; readonly progress: { readonly documentId?: string; readonly versionId?: string } | null }[]
      }
      const failedExtract = jobsBody.data.find((j) => j.type === "ingest.extract_version")
      expect(failedExtract?.state).toBe("failed")
      expect(failedExtract?.attempts).toBe(1)
      expect(failedExtract?.error?.code).toBe("capability_unavailable")
      expect(failedExtract?.error?.message).toMatch(/OPENROUTER_API_KEY/i)
      expect(failedExtract?.progress?.documentId).toBe(docId)
      versionId = failedExtract?.progress?.versionId ?? ""
      expect(versionId).toMatch(/^dv_/)
    } finally {
      connectSpy.mockRestore()
      fetchSpy.mockRestore()
      await unconfigured.close()
    }

    // 2. Recover after configuring credential-free local loopback replay endpoint
    const replay = await startLoopbackReplayServer()
    CLEANUPS.push(() => { void replay.close() })
    const recovered = composeStage2(env, {}, { CS_MODEL_BASE_URL: replay.baseUrl, CS_INGEST_AUTO_APPROVE_USD: "2" })
    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: recovered, getLocalToken: () => TEST_TOKEN })
      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${docId}/versions/${versionId}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      await drainWorkerJobs(recovered)

      expect(replay.getRequestCount()).toBeGreaterThanOrEqual(3)
      const docsAfter = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly displayState: string; readonly itemCount: number }[]
      }
      expect(docsAfter.data[0].displayState).toBe("ready")
      expect(docsAfter.data[0].itemCount).toBe(2)

      const items = queryDb<{ kind: string; title: string; extraction_status: string }>(
        env,
        "select kind, title, extraction_status from item_version where status = 'live' order by page_no asc",
      )
      expect(items).toEqual([
        { kind: "chart", title: VECTOR_CHART.title, extraction_status: "complete" },
        { kind: "table", title: "Table 1. Revenue by region", extraction_status: "complete" },
      ])
    } finally {
      await recovered.close()
      await replay.close()
    }
  })

  it("enforces approval threshold (0 calls while waiting or rejected; exactly 1 job on approval) and preserves both citations across v1/v2 versions", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env: Stage2Env = await createStage2Env()
    CLEANUPS.push(env.cleanup)
    // V1 calls page 1 (chart) then page 2 (table); V2 reuses cached page 1 (0 calls) and calls page 2 (table)
    const { transport, calls } = createStage2Transport({
      stage1: (_req, idx) => (idx === 0 ? TWO_PAGE_STAGE1(null, 0) : TWO_PAGE_STAGE1(null, 1)),
      byTask: {
        "extract.table.cells": () => modelOutcome(SPANNING_TABLE_HEADERS, { costUsd: 0.001 }),
      },
    })

    // Threshold $0.05 < two-page high estimate (~$0.19) < ceiling $20
    const container = composeStage2(env, { gatewayTransport: transport }, {
      CS_INGEST_AUTO_APPROVE_USD: "0.05",
      CS_INGEST_MAX_USD_PER_DOCUMENT: "20",
    })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    const pdfV1 = buildN3TwoPageFixture()
    const pdfReject = buildPdf([vectorChartPage({ names: ["Gamma", "Delta"] }), spanningTablePage()])
    const pdfV2 = buildPdf([
      vectorChartPage(),
      spanningTablePage([
        ["North", "20.1", "21.2", "22.3", "23.4"],
        ...SPANNING_TABLE_ROWS.slice(1),
      ]),
    ])

    try {
      // A. Rejection case: above threshold -> awaiting_start -> cancel -> rejected with 0 calls, start returns 409
      const upRej = await uploadPdfViaHttp({ container, filename: "reject-me.pdf", bytes: pdfReject, idempotencyKey: "n3-rej-0000000000001" })
      expect(upRej.status).toBe(202)
      await drainWorkerJobs(container)
      expect(calls).toHaveLength(0)

      const docs1 = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string; readonly displayState: string; readonly estimate: { readonly costMicrosHigh: number } | null }[]
      }
      expect(docs1.data[0].displayState).toBe("awaiting_start")
      const rejDocId = docs1.data[0].id
      const rejVers = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${rejDocId}/versions`, { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string }[]
      }
      const rejVid = rejVers.data[0].id

      const cancelRej = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${rejDocId}/versions/${rejVid}/cancel`, { method: "POST", headers: authHeaders() }))
      expect(cancelRej.status).toBe(200)
      await drainWorkerJobs(container)
      expect(calls).toHaveLength(0)

      const startAfterCancel = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${rejDocId}/versions/${rejVid}/start`, { method: "POST", headers: authHeaders() }))
      expect(startAfterCancel.status).toBe(409)
      expect(calls).toHaveLength(0)

      // B. Approval case: upload V1 -> awaiting_start (0 calls) -> approve twice -> releases EXACTLY 1 extract job
      const upV1 = await uploadPdfViaHttp({ container, filename: "quarterly-brief.pdf", bytes: pdfV1, idempotencyKey: "n3-v1-00000000000001" })
      expect(upV1.status).toBe(202)
      await drainWorkerJobs(container)
      expect(calls).toHaveLength(0)

      const docs2 = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string; readonly locator: string; readonly displayState: string }[]
      }
      const briefDoc = docs2.data.find((d) => d.locator === "quarterly-brief.pdf")
      expect(briefDoc?.displayState).toBe("awaiting_start")
      const briefDocId = briefDoc?.id ?? ""
      const v1List = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${briefDocId}/versions`, { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string }[]
      }
      const v1Id = v1List.data[0].id

      const start1 = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${briefDocId}/versions/${v1Id}/start`, { method: "POST", headers: authHeaders() }))
      const start2 = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${briefDocId}/versions/${v1Id}/start`, { method: "POST", headers: authHeaders() }))
      expect(start1.status).toBe(202)
      expect(start2.status).toBe(202)
      const s1Body = (await start1.json()) as { jobId: string }
      const s2Body = (await start2.json()) as { jobId: string }
      expect(s1Body.jobId).toBe(s2Body.jobId)
      expect(queryDb(env, "select id from job where type = 'ingest.extract_version' and instr(payload_json, ?) > 0", v1Id)).toHaveLength(1)

      await drainWorkerJobs(container)

      // Duplicate case (identical bytes) -> 409 duplicate, still 1 version for briefDoc
      const dupV1 = await uploadPdfViaHttp({ container, filename: "quarterly-brief.pdf", bytes: pdfV1, idempotencyKey: "n3-v1-dup-0000000001" })
      expect(dupV1.status).toBe(409)
      expect(dupV1.body.code).toBe("duplicate")
      expect(queryDb(env, "select id from document_version where document_id = ?", briefDocId)).toHaveLength(1)

      // C. Second version (changed bytes at same filename) -> 2 distinct version IDs & both citations preserved
      const upV2 = await uploadPdfViaHttp({ container, filename: "quarterly-brief.pdf", bytes: pdfV2, idempotencyKey: "n3-v2-00000000000001" })
      expect(upV2.status).toBe(202)
      await drainWorkerJobs(container)

      const vListAfter = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${briefDocId}/versions`, { headers: authHeaders() }))).json()) as {
        readonly data: readonly { readonly id: string; readonly versionNo: number }[]
      }
      expect(vListAfter.data).toHaveLength(2)
      const v2Id = vListAfter.data.find((v) => v.versionNo === 2)?.id ?? ""
      expect(v2Id).toBeTruthy()
      expect(v2Id).not.toBe(v1Id)

      const approveV2 = await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${briefDocId}/versions/${v2Id}/start`, { method: "POST", headers: authHeaders() }))
      expect(approveV2.status).toBe(202)
      await drainWorkerJobs(container)

      const tableVersions = queryDb<{ item_id: string; id: string; document_version_id: string; status: string }>(
        env,
        "select item_id, id, document_version_id, status from item_version where kind = 'table' order by created_at asc, id asc",
      )
      expect(tableVersions).toHaveLength(2)
      expect(tableVersions[0].document_version_id).toBe(v1Id)
      expect(tableVersions[1].document_version_id).toBe(v2Id)

      const cit1 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${tableVersions[0].item_id}/citation?version=${tableVersions[0].id}`, { headers: authHeaders() }),
      )
      const cit2 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${tableVersions[1].item_id}/citation?version=${tableVersions[1].id}`, { headers: authHeaders() }),
      )
      expect(cit1.status).toBe(200)
      expect(cit2.status).toBe(200)
      const cit1Body = (await cit1.json()) as { text: string; fields: { itemVersionId: string; pageNo: number } }
      const cit2Body = (await cit2.json()) as { text: string; fields: { itemVersionId: string; pageNo: number } }
      expect(cit1Body.fields.itemVersionId).toBe(tableVersions[0].id)
      expect(cit2Body.fields.itemVersionId).toBe(tableVersions[1].id)
      expect(cit1Body.fields.pageNo).toBe(2)
      expect(cit2Body.fields.pageNo).toBe(2)
      expect(cit1Body.text).toContain("Table 1. Revenue by region")
      expect(cit2Body.text).toContain("Table 1. Revenue by region")
    } finally {
      await container.close()
    }
  })

  it("preserves original crops and citations on structured extraction failure and marks numbers unavailable", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env: Stage2Env = await createStage2Env()
    CLEANUPS.push(env.cleanup)

    const { transport } = createStage2Transport({
      stage1: (_req, idx) =>
        idx === 0
          ? [{ kind: "chart", title: "Chart 2. Raster picture", title_printed: true, summary: "Raster chart", key_figures: [], box_2d: boxFor(RASTER_CHART_BBOX) }]
          : [{ kind: "table", title: "Table 1. Revenue by region", title_printed: true, summary: "Table", key_figures: [], box_2d: boxFor(SPANNING_TABLE_BBOX) }],
      byTask: {
        "extract.chart.series": () => { throw new GatewayError("provider_error", "upstream extraction failure") },
        "extract.table.cells": () => { throw new GatewayError("schema_invalid", "malformed header json") },
      },
    })

    const container = composeStage2(env, { gatewayTransport: transport })
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    const pdf = buildPdf([rasterChartPage(), spanningTablePage()])

    try {
      await uploadPdfViaHttp({ container, filename: "struct-fail.pdf", bytes: pdf, idempotencyKey: "n3-sfail-00000000001" })
      await drainWorkerJobs(container)

      const items = queryDb<{ item_id: string; kind: string; crop_sha256: string | null; extraction_status: string }>(
        env,
        "select item_id, kind, crop_sha256, extraction_status from item_version where status = 'live' order by page_no asc",
      )
      expect(items).toHaveLength(2)
      for (const item of items) {
        expect(item.crop_sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(item.extraction_status).toBe("figures_only")

        const cropRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${item.item_id}/crop`, { headers: authHeaders() }))
        expect(cropRes.status).toBe(200)
        expect((await cropRes.arrayBuffer()).byteLength).toBeGreaterThan(0)

        const citRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${item.item_id}/citation`, { headers: authHeaders() }))
        expect(citRes.status).toBe(200)

        const dataRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${item.item_id}/data`, { headers: authHeaders() }))
        expect(dataRes.status).toBe(200)
        const dataBody = (await dataRes.json()) as { extractionStatus: string; chart: unknown; table: unknown; provenanceBadge: string }
        expect(dataBody.extractionStatus).toBe("figures_only")
        expect(dataBody.chart).toBeNull()
        expect(dataBody.table).toBeNull()
        expect(dataBody.provenanceBadge).toBe("unresolved")
      }
    } finally {
      await container.close()
    }
  })

  it("recovers abandoned work after restart within 180s with 2 pages, 1 version, 1 chart, 1 table, 0 active leftovers, and 0 duplicates", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env: Stage2Env = await createStage2Env()
    CLEANUPS.push(env.cleanup)
    const pdf = buildN3TwoPageFixture()

    // 1. Restart recovery from abandoned mid-extract lease within 180s wall-clock limit
    const { transport } = makeStage2SuccessTransport()

    const c1 = compose(loadConfig({ CS_DATA_ROOT: env.dir, CS_CONFIG_DIR: env.configDir }).config, {
      role: "worker",
      gatewayTransport: transport,
    })
    try {
      const up = await uploadPdfViaHttp({ container: c1, filename: "recovery-two-page.pdf", bytes: pdf, idempotencyKey: "n3-rec-0000000000001" })
      expect(up.status).toBe(202)
      // Run preflight only so ingest.extract_version is queued
      await drainWorkerJobs(c1, 1)

      // Simulate worker crash leaving ingest.extract_version leased and expired
      const db = new BetterSqlite3(path.join(env.dir, "catalog.db"))
      try {
        db.prepare(
          "update job set state = 'leased', attempts = 1, lease_owner = 'crashed-worker', lease_expires_at = ? where type = 'ingest.extract_version'",
        ).run(new Date(Date.now() - 5_000).toISOString())
      } finally {
        db.close()
      }
    } finally {
      await c1.close()
    }

    // Restart fresh worker loop and measure real wall-clock recovery time (< 180s)
    const startedAt = Date.now()
    const c2 = compose(loadConfig({ CS_DATA_ROOT: env.dir, CS_CONFIG_DIR: env.configDir }).config, {
      role: "worker",
      gatewayTransport: transport,
    })
    try {
      const reg = createHandlerRegistry()
      registerMaintenanceHandlers(reg)
      const loop = createWorkerJobLoop({
        workerId: "w-recovered",
        queue: c2.sqliteJobs ?? c2.jobs,
        registry: reg,
        services: c2.services,
        concurrency: 2,
        pollIntervalMs: 25,
        reapIntervalMs: 60_000,
      })
      loop.start()
      try {
        await waitForRecoveryComplete(env, 180_000)
      } finally {
        await loop.stop(5_000)
      }

      const elapsedMs = Date.now() - startedAt
      expect(elapsedMs).toBeLessThan(180_000)

      expect(queryDb<{ c: number }>(env, "select count(*) as c from document")[0].c).toBe(1)
      expect(queryDb<{ c: number }>(env, "select count(*) as c from document_version")[0].c).toBe(1)
      expect(queryDb<{ c: number }>(env, "select count(*) as c from page where status = 'ok'")[0].c).toBe(2)
      expect(queryDb<{ c: number }>(env, "select count(*) as c from job where state in ('queued', 'leased')")[0].c).toBe(0)

      const liveItems = queryDb<{ kind: string; title: string }>(
        env,
        "select kind, title from item_version where status = 'live' order by page_no asc",
      )
      expect(liveItems).toEqual([
        { kind: "chart", title: VECTOR_CHART.title },
        { kind: "table", title: "Table 1. Revenue by region" },
      ])

      const obsCount = queryDb<{ c: number }>(env, "select count(*) as c from observation")[0].c
      const cellCount = queryDb<{ c: number }>(env, "select count(*) as c from table_cell")[0].c
      expect(obsCount).toBe(8)
      expect(cellCount).toBeGreaterThanOrEqual(20)
    } finally {
      await c2.close()
    }
  }, 210_000)

  it("supports cancellation and retry with credential-free replay, targeted retry of a single failed page, and concurrent duplicate deduplication", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env: Stage2Env = await createStage2Env()
    CLEANUPS.push(env.cleanup)
    const pdf = buildN3TwoPageFixture()

    let stage1Count = 0
    let cancelAfterFirstPage = true
    let failPage2Once = true
    let containerRef: ReturnType<typeof composeStage2> | null = null

    const { transport } = createStage2Transport({
      stage1: (_req, idx) => {
        stage1Count += 1
        if (cancelAfterFirstPage && stage1Count === 1 && containerRef) {
          cancelAfterFirstPage = false
          const db = new BetterSqlite3(path.join(env.dir, "catalog.db"))
          try {
            db.prepare(
              "update job set cancel_requested_at = ? where type = 'ingest.extract_version' and state in ('queued', 'leased')",
            ).run("2026-12-30T12:01:00.000Z")
          } finally {
            db.close()
          }
          return TWO_PAGE_STAGE1(null, 0)
        }
        // On retry pass, fail page 2 once (malformed item alongside valid) -> targeted retry fixes only page 2
        if (failPage2Once && stage1Count === 2) {
          failPage2Once = false
          return [
            ...TWO_PAGE_STAGE1(null, 1),
            { kind: "chart", title: "", title_printed: false, summary: "", key_figures: [], box_2d: [900, 900, 100, 100] },
          ]
        }
        return TWO_PAGE_STAGE1(null, idx === 0 ? 0 : 1)
      },
      byTask: {
        "extract.table.cells": () => modelOutcome(SPANNING_TABLE_HEADERS, { costUsd: 0.001 }),
      },
    })

    let nowMs = Date.parse("2026-12-30T12:00:00.000Z")
    const container = composeStage2(env, { clock: { now: () => new Date(nowMs) }, gatewayTransport: transport })
    containerRef = container
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      // 1. Concurrent duplicates of the 2-page fixture -> 1 accepted, 1 duplicate 409, 1 version
      const stageUpload = async (name: string) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: name, bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
          }),
        )
        const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
        await dispatch(
          new Request(`http://127.0.0.1:3000${uploadUrl}`, {
            method: "PUT",
            headers: authHeaders({ "content-type": "application/pdf" }),
            body: Buffer.from(pdf),
          }),
        )
        return id
      }
      const [u1, u2] = await Promise.all([stageUpload("dup.pdf"), stageUpload("dup.pdf")])
      const [r1, r2] = await Promise.all([
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${u1}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "n3-cdup-1-0000000001" }), body: JSON.stringify({}) })),
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${u2}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "n3-cdup-2-0000000001" }), body: JSON.stringify({}) })),
      ])
      expect([r1.status, r2.status].toSorted((a, b) => a - b)).toEqual([202, 409])

      // 2. Drain hits mid-extraction cancellation right after page 1 (page 2 NOT called)
      await drainWorkerJobs(container)
      expect(stage1Count).toBe(1)
      expect(queryDb<{ state: string }>(env, "select state from job where type = 'ingest.extract_version'")[0].state).toBe("canceled")

      const [dv] = queryDb<{ id: string; document_id: string }>(env, "select id, document_id from document_version")
      expect(queryDb<{ c: number }>(env, "select count(*) as c from document_version")[0].c).toBe(1)

      // 3. Retry after cancellation -> resumes page 2 (which is partial once), publishes
      const retryAll = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryAll.status).toBe(202)
      await drainWorkerJobs(container)
      expect(stage1Count).toBe(2)
      expect(queryDb<{ status: string }>(env, "select status from page where page_no = 2")[0].status).toBe("partial")

      // 4. Targeted retry of ONLY page 2 -> exactly 1 Stage-1 call, page 2 becomes ok
      const callsBeforeTargeted = stage1Count
      const retryPage2 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ pages: [2] }),
        }),
      )
      expect(retryPage2.status).toBe(202)
      // Advance clock past post-publish asset.variants delay (1s) so all deferred jobs drain cleanly
      nowMs += 5_000
      await drainWorkerJobs(container)

      expect(stage1Count - callsBeforeTargeted).toBe(1)
      expect(queryDb<{ status: string }>(env, "select status from page order by page_no asc").map((r) => r.status)).toEqual(["ok", "ok"])
      expect(queryDb<{ c: number }>(env, "select count(*) as c from document_version")[0].c).toBe(1)
      expect(queryDb<{ c: number }>(env, "select count(*) as c from job where state in ('queued', 'leased')")[0].c).toBe(0)
    } finally {
      await container.close()
    }
  }, 60_000)
})
