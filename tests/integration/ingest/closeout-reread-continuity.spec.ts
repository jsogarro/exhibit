import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import {
  authHeaders,
  createFastDeterministicPdfProcessor,
  createSimpleStage1Transport,
  drainWorkerJobs,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
  TEST_TOKEN,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

async function searchTitles(dispatch: ReturnType<typeof createV1Dispatcher>, query: string): Promise<string[]> {
  const res = await dispatch(new Request(`http://127.0.0.1:3000/v1/search?q=${encodeURIComponent(query)}&mode=keyword`, { headers: authHeaders() }))
  const body = (await res.json()) as { data: { title: string }[] }
  return body.data.map((h) => h.title)
}

describe("ingest/closeout-reread-continuity", () => {
  it("mixed-result Re-read keeps failed page's live items intact while swapping succeeded page and emitting warning", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-high1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["High1 Alpha Page One", "High1 Beta Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Initial Page One Chart", title_printed: true, summary: "Old p1", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 2) {
        return makeStage1OkOutcome([
          { kind: "table", title: "Original Page Two Table", title_printed: true, summary: "Keep p2", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 3) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Swapped Page One Chart", title_printed: true, summary: "New p1", key_figures: ["3"], box_2d: [100, 100, 400, 700] },
        ])
      }
      return {
        kind: "ok",
        payload: { choices: [{ message: { content: "not valid json {{" }, finish_reason: "stop" }] },
        actualModel: "google/gemini-2.5-flash-lite",
        actualProvider: "Google",
        inputTokens: 100,
        outputTokens: 20,
        providerCostUsd: 0.001,
        latencyMs: 10,
      }
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "mixed-reread.pdf", bytes: pdf, idempotencyKey: "high1-mixed-reread-001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.close()

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      const retryBody = (await retryRes.json()) as { jobId: string }
      await drainWorkerJobs(container)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvAfter = db2.prepare("select state from document_version where id = ?").get(dv.id) as { state: string }
      const p2 = db2.prepare("select status from page where document_version_id = ? and page_no = 2").get(dv.id) as { status: string }
      const p2Live = db2
        .prepare("select title from item_version where document_version_id = ? and page_no = 2 and status = 'live'")
        .all(dv.id) as { title: string }[]
      const warnEvents = db2
        .prepare("select detail_json from job_event where job_id = ? and stage = 'job.warning'")
        .all(retryBody.jobId) as { detail_json: string }[]
      db2.close()

      expect(dvAfter.state).toBe("published")
      expect(p2.status).toBe("ok")
      expect(p2Live.map((r) => r.title)).toEqual(["Original Page Two Table"])
      expect(warnEvents.some((e) => e.detail_json.includes('"page":2'))).toBe(true)

      expect(await searchTitles(dispatch, "Swapped")).toEqual(["Swapped Page One Chart"])
      expect(await searchTitles(dispatch, "Initial")).toEqual([])
      expect(await searchTitles(dispatch, "Original")).toEqual(["Original Page Two Table"])
    } finally {
      await container.close()
    }
  })

  it("budget stop during Re-read preserves published version and ready inbox, and refreshes search for committed pages", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-high2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["High2 Budget Page One", "High2 Budget Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    // Budget = 1.25 * (2 * 20_000) = 50_000 micros.
    // Initial 2 pages spend 15_000 each = 30_000, leaving 20_000 remaining.
    // Re-read page 1 reserves 20_000 (ok), settles 15_000 (leaving 5_000); page 2 reservation fails with budget stop.
    let callNo = 0
    const titles = ["OriginalAlphaChart", "OriginalBetaChart", "SwappedAlphaChart"]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "Budget Swapped Page One"
      callNo += 1
      return makeStage1OkOutcome(
        [{ kind: "chart", title, title_printed: true, summary: "Budget test", key_figures: ["1"], box_2d: [100, 100, 400, 700] }],
        { costUsd: 0.015 },
      )
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      {
        clock,
        role: "worker",
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: transport,
        getPrices: () => ({
          stage1PerPageMicros: 20_000,
          stage1FallbackHopsMicros: [],
          stage2MedianPerItemMicros: 0,
          stage2FallbackHopsMicros: [],
        }),
      },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "budget-reread.pdf", bytes: pdf, idempotencyKey: "high2-budget-reread-001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(2)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.close()

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(3)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvAfter = db2.prepare("select state, publish_blockers_json from document_version where id = ?").get(dv.id) as {
        state: string
        publish_blockers_json: string | null
      }
      const inboxAfter = db2.prepare("select state from inbox_item where document_version_id = ?").get(dv.id) as { state: string }
      db2.close()

      expect(dvAfter.state).toBe("published")
      expect(dvAfter.publish_blockers_json).toBeNull()
      expect(inboxAfter.state).toBe("ready")

      expect(await searchTitles(dispatch, "SwappedAlphaChart")).toEqual(["SwappedAlphaChart"])
      expect(await searchTitles(dispatch, "OriginalAlphaChart")).toEqual([])
      expect(await searchTitles(dispatch, "OriginalBetaChart")).toEqual(["OriginalBetaChart"])
    } finally {
      await container.close()
    }
  })

  it("mid-Re-read cancellation via HTTP cancel route refreshes search for pages already committed", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m4-cancel-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["M4 Cancel Page One", "M4 Cancel Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    let targetDocId = ""
    let targetDvId = ""
    let dispatchRef: ReturnType<typeof createV1Dispatcher> | null = null
    const transport = createSimpleStage1Transport(async () => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "PreCancelAlphaChart", title_printed: true, summary: "Old", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 2) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "PreCancelBetaChart", title_printed: true, summary: "Old", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 3 && dispatchRef && targetDocId && targetDvId) {
        const res = await dispatchRef(
          new Request(`http://127.0.0.1:3000/v1/documents/${targetDocId}/versions/${targetDvId}/cancel`, {
            method: "POST",
            headers: authHeaders(),
          }),
        )
        expect(res.status).toBe(200)
      }
      return makeStage1OkOutcome([
        { kind: "chart", title: "PostCancelAlphaChart", title_printed: true, summary: "New", key_figures: ["3"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    dispatchRef = dispatch

    try {
      const up = await uploadPdfViaHttp({ container, filename: "cancel-reread.pdf", bytes: pdf, idempotencyKey: "m4-cancel-reread-0001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.close()
      targetDocId = dv.document_id
      targetDvId = dv.id

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(3)

      expect(await searchTitles(dispatch, "PostCancelAlphaChart")).toEqual(["PostCancelAlphaChart"])
      expect(await searchTitles(dispatch, "PreCancelAlphaChart")).toEqual([])
      expect(await searchTitles(dispatch, "PreCancelBetaChart")).toEqual(["PreCancelBetaChart"])
    } finally {
      await container.close()
    }
  })
})
