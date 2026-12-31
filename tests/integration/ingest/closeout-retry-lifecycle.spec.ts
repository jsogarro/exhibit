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

describe("ingest/closeout-retry-lifecycle (F3/F4/M2)", () => {
  it("full Re-read on a published version re-extracts all pages without demoting/stranding publication and refreshes search", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-f3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["F3 Page One Revenue", "F3 Page Two Margin"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo <= 2) {
        return makeStage1OkOutcome([
          {
            kind: callNo === 1 ? "chart" : "table",
            title: callNo === 1 ? "Initial Revenue Chart" : "Initial Margin Table",
            title_printed: true,
            summary: "Initial pass summary",
            key_figures: ["10%"],
            box_2d: [100, 100, 450, 750],
          },
        ])
      }
      const pIdx = callNo - 2
      return makeStage1OkOutcome([
        {
          kind: pIdx === 1 ? "chart" : "table",
          title: pIdx === 1 ? "Reread Revenue Chart" : "Reread Margin Table",
          title_printed: true,
          summary: "Re-read pass summary",
          key_figures: ["12%"],
          box_2d: [100, 100, 450, 750],
        },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "reread-doc.pdf", bytes: pdf, idempotencyKey: "f3-reread-upload-001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(2)

      const dbBefore = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = dbBefore.prepare("select id, document_id, state from document_version limit 1").get() as { id: string; document_id: string; state: string }
      dbBefore.close()
      expect(dv.state).toBe("published")

      // Full Re-read (no pages filter) on published version
      const rereadRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(rereadRes.status).toBe(202)
      await drainWorkerJobs(container)

      // Both pages re-extracted; document stays published & ready
      expect(callNo).toBe(4)
      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvAfter = dbAfter.prepare("select state from document_version where id = ?").get(dv.id) as { state: string }
      dbAfter.close()
      expect(dvAfter.state).toBe("published")

      const libRes = await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: authHeaders() }))
      const libBody = (await libRes.json()) as { data: { id: string; displayState: string }[] }
      expect(libBody.data[0].displayState).toBe("ready")

      const searchNew = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=Reread+Revenue&mode=keyword", { headers: authHeaders() }))
      const searchNewBody = (await searchNew.json()) as { data: { title: string }[] }
      expect(searchNewBody.data.map((h) => h.title)).toContain("Reread Revenue Chart")
    } finally {
      await container.close()
    }
  })

  it("targeted retry preserves historical item citations, maintains stable itemId, and refreshes keyword retrieval", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-f4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["F4 Alpha Page One", "F4 Beta Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Original Alpha Chart", title_printed: true, summary: "Alpha growth", key_figures: ["5%"], box_2d: [100, 100, 450, 750] },
        ])
      }
      if (callNo === 2) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Stable Beta Chart", title_printed: true, summary: "Unchanged summary", key_figures: ["42"], box_2d: [100, 100, 350, 750] },
          { kind: "table", title: "Original Beta Table", title_printed: true, summary: "Beta old figures", key_figures: ["10"], box_2d: [400, 100, 700, 750] },
        ])
      }
      return makeStage1OkOutcome([
        { kind: "chart", title: "Stable Beta Chart", title_printed: true, summary: "Unchanged summary", key_figures: ["42"], box_2d: [100, 100, 350, 750] },
        { kind: "table", title: "Refined Beta Table", title_printed: true, summary: "Beta updated figures", key_figures: ["99"], box_2d: [400, 100, 700, 750] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "targeted-doc.pdf", bytes: pdf, idempotencyKey: "f4-target-upload-001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(2)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      const oldP2Items = db
        .prepare("select id, item_id, title from item_version where document_version_id = ? and page_no = 2 and status = 'live' order by ordinal asc")
        .all(dv.id) as { id: string; item_id: string; title: string }[]
      db.close()
      expect(oldP2Items.map((r) => r.title)).toEqual(["Stable Beta Chart", "Original Beta Table"])
      const [oldStable, oldTable] = oldP2Items

      // Targeted retry on page 2 only
      const retryP2 = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ pages: [2] }),
        }),
      )
      expect(retryP2.status).toBe(202)
      await drainWorkerJobs(container)
      expect(callNo).toBe(3)

      // 1. Unchanged item keeps stable itemId with new itemVersionId & historical supersededBy link
      const liveStableRes = await dispatch(new Request(`http://127.0.0.1:3000/v1/items/${oldStable.item_id}`, { headers: authHeaders() }))
      expect(liveStableRes.status).toBe(200)
      const liveStable = (await liveStableRes.json()) as { itemId: string; itemVersionId: string; title: string; status: string }
      expect(liveStable.itemId).toBe(oldStable.item_id)
      expect(liveStable.itemVersionId).not.toBe(oldStable.id)
      expect(liveStable.status).toBe("live")

      const histStableRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${oldStable.item_id}?version=${oldStable.id}`, { headers: authHeaders() }),
      )
      expect(histStableRes.status).toBe(200)
      const histStable = (await histStableRes.json()) as { status: string; supersededBy: string | null }
      expect(histStable.status).toBe("superseded")
      expect(histStable.supersededBy).toBe(liveStable.itemVersionId)

      // 2. Changed/retired historical itemVersionId remains resolvable with citation intact
      const histTableRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${oldTable.item_id}?version=${oldTable.id}`, { headers: authHeaders() }),
      )
      expect(histTableRes.status).toBe(200)
      const histTable = (await histTableRes.json()) as { title: string; status: string }
      expect(histTable.title).toBe("Original Beta Table")
      expect(histTable.status).toBe("superseded")

      const histCitRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${oldTable.item_id}/citation?version=${oldTable.id}`, { headers: authHeaders() }),
      )
      expect(histCitRes.status).toBe(200)

      // 3. Keyword search reflects updated item and removes stale superseded title
      const searchUpdated = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=Refined&mode=keyword", { headers: authHeaders() }))
      const updatedHits = ((await searchUpdated.json()) as { data: { itemVersionId: string; title: string }[] }).data
      expect(updatedHits.map((h) => h.title)).toEqual(["Refined Beta Table"])

      const searchStale = await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=Original+Beta&mode=keyword", { headers: authHeaders() }))
      const staleHits = ((await searchStale.json()) as { data: { itemVersionId: string; title: string }[] }).data
      expect(staleHits.map((h) => h.title)).not.toContain("Original Beta Table")
    } finally {
      await container.close()
    }
  })

  it("transitions terminal provider_error (dead job) and mid-extraction cancellation out of reading into failed state", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m2-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    await prepareDataRoot(dir, { clock })

    const pdfErr = generateDistinctPagesPdf(["M2 Terminal Provider Error Page"])
    const pdfCancel = generateDistinctPagesPdf(["M2 Cancel Page 1", "M2 Cancel Page 2"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfErr), ["M2 Terminal Provider Error Page"]],
      [sha256Hex(pdfCancel), ["M2 Cancel Page 1", "M2 Cancel Page 2"]],
    ])

    let mode: "fail" | "cancel" = "fail"
    let dispatchRef: ReturnType<typeof createV1Dispatcher> | null = null
    let cancelTarget: { documentId: string; versionId: string } | null = null
    const transport = createSimpleStage1Transport(async () => {
      if (mode === "fail") {
        return { kind: "error", code: "provider_error", message: "OpenRouter HTTP 401: Invalid API key", fallbackReason: "policy" }
      }
      if (dispatchRef && cancelTarget) {
        const res = await dispatchRef(
          new Request(`http://127.0.0.1:3000/v1/documents/${cancelTarget.documentId}/versions/${cancelTarget.versionId}/cancel`, {
            method: "POST",
            headers: authHeaders(),
          }),
        )
        expect(res.status).toBe(200)
      }
      return makeStage1OkOutcome([
        { kind: "chart", title: "Page 1 Before Cancel", title_printed: true, summary: "Summary", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    dispatchRef = dispatch

    try {
      // 1. Terminal provider_error exhausts retries -> job dead, document displayState MUST become 'failed' (not stuck 'reading')
      const up1 = await uploadPdfViaHttp({ container, filename: "provider-fail.pdf", bytes: pdfErr, idempotencyKey: "m2-provider-fail-001" })
      expect(up1.status).toBe(202)
      for (let i = 0; i < 7; i += 1) {
        await drainWorkerJobs(container)
        nowMs += 5_000_000 // advance past max 1h+jitter retry backoff until dead
      }

      const docs1 = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { locator: string; displayState: string }[]
      }).data
      const failDoc = docs1.find((d) => d.locator === "provider-fail.pdf")
      expect(failDoc?.displayState).toBe("failed")

      // 2. Mid-Stage-1 cancel via HTTP cancel route -> document displayState MUST become 'failed' (not stuck 'reading')
      mode = "cancel"
      const up2 = await uploadPdfViaHttp({ container, filename: "mid-cancel.pdf", bytes: pdfCancel, idempotencyKey: "m2-mid-cancel-000001" })
      expect(up2.status).toBe(202)
      await drainWorkerJobs(container, 1)
      const dbCancel = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const cancelRow = dbCancel
        .prepare("select id, document_id from document_version where pdf_sha256 = ?")
        .get(sha256Hex(pdfCancel)) as { id: string; document_id: string }
      dbCancel.close()
      cancelTarget = { documentId: cancelRow.document_id, versionId: cancelRow.id }
      await drainWorkerJobs(container)

      const docs2 = ((await (await dispatch(new Request("http://127.0.0.1:3000/v1/documents", { headers: authHeaders() }))).json()) as {
        data: { locator: string; displayState: string }[]
      }).data
      const cancelDoc = docs2.find((d) => d.locator === "mid-cancel.pdf")
      expect(cancelDoc?.displayState).toBe("failed")
    } finally {
      await container.close()
    }
  })

  it("rollback to a version that underwent an in-place live retry restores only post-retry items and keeps search + stats accurate", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-rollback-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pdfV1 = generateDistinctPagesPdf(["Rollback V1 Page"])
    const pdfV2 = generateDistinctPagesPdf(["Rollback V2 Page"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["Rollback V1 Page"]],
      [sha256Hex(pdfV2), ["Rollback V2 Page"]],
    ])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Obsolete V1 Chart", title_printed: true, summary: "Before live retry", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 2) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "PostRetry V1 Chart", title_printed: true, summary: "After live retry", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
        ])
      }
      return makeStage1OkOutcome([
        { kind: "chart", title: "Newer V2 Chart", title_printed: true, summary: "Version two", key_figures: ["3"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up1 = await uploadPdfViaHttp({ container, filename: "rollback-retry.pdf", bytes: pdfV1, idempotencyKey: "rb-live-retry-v1-0001" })
      expect(up1.status).toBe(202)
      await drainWorkerJobs(container)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const v1 = db1.prepare("select id, document_id from document_version where version_no = 1").get() as { id: string; document_id: string }
      db1.close()

      const reread = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${v1.document_id}/versions/${v1.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(reread.status).toBe(202)
      await drainWorkerJobs(container)

      const up2 = await uploadPdfViaHttp({ container, filename: "rollback-retry.pdf", bytes: pdfV2, idempotencyKey: "rb-live-retry-v2-0002" })
      expect(up2.status).toBe(202)
      await drainWorkerJobs(container)

      const rb = await container.publish.rollbackVersion(
        { workspaceId: prep.defaultWorkspaceId, actor: { kind: "user", userId: prep.localUserId }, requestId: "req-rb-retry" },
        { targetVersionId: v1.id as never, ownerId: "w-rb-retry", reason: "Restore retried v1" },
      )
      expect(rb.status).toBe("published")

      const hitPostRetry = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=PostRetry&mode=keyword", { headers: authHeaders() }))).json()) as { data: { title: string }[] }
      const hitObsolete = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=Obsolete&mode=keyword", { headers: authHeaders() }))).json()) as { data: { title: string }[] }
      const hitV2 = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/search?q=Newer&mode=keyword", { headers: authHeaders() }))).json()) as { data: { title: string }[] }

      expect(hitPostRetry.data.map((h) => h.title)).toEqual(["PostRetry V1 Chart"])
      expect(hitObsolete.data).toHaveLength(0)
      expect(hitV2.data).toHaveLength(0)

      const dbEnd = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const liveRows = dbEnd.prepare("select title from item_version where document_version_id = ? and status = 'live'").all(v1.id) as { title: string }[]
      const stats = dbEnd.prepare("select charts from corpus_stats where workspace_id = ?").get(prep.defaultWorkspaceId) as { charts: number }
      dbEnd.close()
      expect(liveRows.map((r) => r.title)).toEqual(["PostRetry V1 Chart"])
      expect(stats.charts).toBe(1)
    } finally {
      await container.close()
    }
  })
})
