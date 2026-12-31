import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { IllegalVersionTransitionError } from "../../../core/domain/publish/state-machine"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createHandlerRegistry } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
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
  const res = await dispatch(
    new Request(`http://127.0.0.1:3000/v1/search?q=${encodeURIComponent(query)}&mode=keyword`, {
      headers: authHeaders(),
    }),
  )
  const body = (await res.json()) as { data: { title: string }[] }
  return body.data.map((h) => h.title)
}

describe("ingest/closeout-pass3-residuals", () => {
  it("rejects page-subset retry on a failed version with 409 before enqueue and treats illegal_version_transition as non-retryable", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pass3-r1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["Failed Retry Page One", "Failed Retry Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let modelCalls = 0
    const transport = createSimpleStage1Transport(() => {
      modelCalls += 1
      return makeStage1OkOutcome([
        { kind: "chart", title: `Recovered Chart ${String(modelCalls)}`, title_printed: true, summary: "Ok", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "failed-subset.pdf", bytes: pdf, idempotencyKey: "pass3-r1-failed-subset-01" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container, 1)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.close()

      // Cancel queued approved job -> document_version.state = 'failed' with budget_micros > 0
      const cancelRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/cancel`, {
          method: "POST",
          headers: authHeaders(),
        }),
      )
      expect(cancelRes.status).toBe(200)

      // Page-subset retry on a failed version MUST be rejected 409 before enqueueing any job
      const subsetRetry = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ pages: [1] }),
        }),
      )
      expect(subsetRetry.status).toBe(409)
      await drainWorkerJobs(container)
      expect(modelCalls).toBe(0)

      // Full retry on the same failed version still succeeds and publishes
      const fullRetry = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(fullRetry.status).toBe(202)
      await drainWorkerJobs(container)
      expect(modelCalls).toBe(2)

      // IllegalVersionTransitionError must be non-retryable (terminates on attempt 1, never loops 5x)
      const registry = createHandlerRegistry()
      registry.register("test.illegal_transition", () => {
        throw new IllegalVersionTransitionError("failed", "staged")
      })
      const { job } = await container.jobs.enqueue(
        { workspaceId: prep.defaultWorkspaceId, actor: { kind: "system", component: "test" }, requestId: "req-illegal-1" },
        { type: "test.illegal_transition", idempotencyKey: "illegal-transition-test-1", payloadJson: "{}" },
      )
      const loop = createWorkerJobLoop({ queue: container.jobs, registry, workerId: "w-illegal", concurrency: 1 })
      await loop.tickOnce()

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const jobRow = db2.prepare("select state, attempts from job where id = ?").get(job.id) as { state: string; attempts: number }
      db2.close()
      expect(jobRow.state).toBe("failed")
      expect(jobRow.attempts).toBe(1)
    } finally {
      await container.close()
    }
  })

  it("reports needs_review on /v1/library for budget-paused imports and resumes cleanly via reapprove", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pass3-r2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = Array.from({ length: 5 }, (_, i) => `Library Budget Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      return makeStage1OkOutcome(
        [{ kind: "chart", title: `LibBudget Chart ${String(callNo)}`, title_printed: true, summary: "Budget", key_figures: ["1"], box_2d: [100, 100, 400, 700] }],
        { costUsd: 0.02 },
      )
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      {
        clock,
        role: "worker",
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: transport,
        getPrices: () => ({
          stage1PerPageMicros: 6_000,
          stage1FallbackHopsMicros: [],
          stage2MedianPerItemMicros: 0,
          stage2FallbackHopsMicros: [],
        }),
      },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "lib-budget-paused.pdf", bytes: pdf, idempotencyKey: "pass3-r2-lib-budget-0001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      // Actual /v1/library route MUST return displayState: 'needs_review' (NOT 'awaiting_start') with estimate
      const libBefore = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: authHeaders() }))).json()) as {
        data: { id: string; locator: string; displayState: string; estimate: { costMicrosHigh: number } | null }[]
      }
      const pausedDoc = libBefore.data.find((d) => d.locator === "lib-budget-paused.pdf")
      expect(pausedDoc?.displayState).toBe("needs_review")
      expect(pausedDoc?.estimate?.costMicrosHigh).toBeGreaterThan(0)

      // Fetch versions via Library controller flow and resume via /reapprove
      const vers = (await (await dispatch(new Request(`http://127.0.0.1:3000/v1/documents/${String(pausedDoc?.id)}/versions`, { headers: authHeaders() }))).json()) as {
        data: { id: string; state: string }[]
      }
      const reapproveRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${String(pausedDoc?.id)}/versions/${vers.data[0].id}/reapprove`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ budgetMicros: 500_000 }),
        }),
      )
      expect(reapproveRes.status).toBe(202)
      await drainWorkerJobs(container)

      const libAfter = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: authHeaders() }))).json()) as {
        data: { locator: string; displayState: string }[]
      }
      expect(libAfter.data.find((d) => d.locator === "lib-budget-paused.pdf")?.displayState).toBe("ready")
    } finally {
      await container.close()
    }
  })

  it("updates published manifest on interrupted Re-read (cancel and budget stop) so projection rebuild preserves committed pages", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pass3-r3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pagesA = ["Rebuild Cancel Page One", "Rebuild Cancel Page Two"]
    const pdfA = generateDistinctPagesPdf(pagesA)
    const pagesB = ["Rebuild Budget Page One", "Rebuild Budget Page Two"]
    const pdfB = generateDistinctPagesPdf(pagesB)
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfA), pagesA],
      [sha256Hex(pdfB), pagesB],
    ])

    let callNo = 0
    let cancelTarget: { docId: string; dvId: string } | null = null
    let dispatchRef: ReturnType<typeof createV1Dispatcher> | null = null
    const transport = createSimpleStage1Transport(async () => {
      callNo += 1
      if (callNo === 1) return makeStage1OkOutcome([{ kind: "chart", title: "CancelOldP1", title_printed: true, summary: "Old", key_figures: ["1"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.001 })
      if (callNo === 2) return makeStage1OkOutcome([{ kind: "chart", title: "CancelOldP2", title_printed: true, summary: "Old", key_figures: ["2"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.001 })
      if (callNo === 3) {
        if (dispatchRef && cancelTarget) {
          await dispatchRef(
            new Request(`http://127.0.0.1:3000/v1/documents/${cancelTarget.docId}/versions/${cancelTarget.dvId}/cancel`, {
              method: "POST",
              headers: authHeaders(),
            }),
          )
        }
        return makeStage1OkOutcome([{ kind: "chart", title: "CancelCommittedP1", title_printed: true, summary: "New", key_figures: ["3"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.001 })
      }
      if (callNo === 4) return makeStage1OkOutcome([{ kind: "chart", title: "BudgetOldP1", title_printed: true, summary: "Old", key_figures: ["4"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.015 })
      if (callNo === 5) return makeStage1OkOutcome([{ kind: "chart", title: "BudgetOldP2", title_printed: true, summary: "Old", key_figures: ["5"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.015 })
      return makeStage1OkOutcome([{ kind: "chart", title: "BudgetCommittedP1", title_printed: true, summary: "New", key_figures: ["6"], box_2d: [100, 100, 400, 700] }], { costUsd: 0.015 })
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
    dispatchRef = dispatch

    try {
      // A: Interrupted Re-read via HTTP cancel
      await uploadPdfViaHttp({ container, filename: "rebuild-cancel.pdf", bytes: pdfA, idempotencyKey: "pass3-r3-rebuild-cancel-1" })
      await drainWorkerJobs(container)

      const dbA1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvA = dbA1.prepare("select id, document_id, manifest_sha256 from document_version where pdf_sha256 = ?").get(sha256Hex(pdfA)) as {
        id: string
        document_id: string
        manifest_sha256: string
      }
      dbA1.close()
      cancelTarget = { docId: dvA.document_id, dvId: dvA.id }

      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dvA.document_id}/versions/${dvA.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorkerJobs(container)

      const dbA2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const manifestAfterCancel = (dbA2.prepare("select manifest_sha256 from document_version where id = ?").get(dvA.id) as { manifest_sha256: string }).manifest_sha256
      dbA2.close()
      expect(manifestAfterCancel).not.toBe(dvA.manifest_sha256)

      await container.projection.rebuild({ workspaceId: prep.defaultWorkspaceId, documentVersionId: dvA.id as never })
      const dbA3 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const liveA = (dbA3.prepare("select title from item_version where document_version_id = ? and status = 'live' order by page_no").all(dvA.id) as { title: string }[]).map((r) => r.title)
      dbA3.close()
      expect(liveA).toEqual(["CancelCommittedP1", "CancelOldP2"])

      // B: Interrupted Re-read via budget stop
      await uploadPdfViaHttp({ container, filename: "rebuild-budget.pdf", bytes: pdfB, idempotencyKey: "pass3-r3-rebuild-budget-2" })
      await drainWorkerJobs(container)

      const dbB1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvB = dbB1.prepare("select id, document_id, manifest_sha256 from document_version where pdf_sha256 = ?").get(sha256Hex(pdfB)) as {
        id: string
        document_id: string
        manifest_sha256: string
      }
      dbB1.close()

      await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dvB.document_id}/versions/${dvB.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      await drainWorkerJobs(container)

      const dbB2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const manifestAfterBudget = (dbB2.prepare("select manifest_sha256 from document_version where id = ?").get(dvB.id) as { manifest_sha256: string }).manifest_sha256
      dbB2.close()
      expect(manifestAfterBudget).not.toBe(dvB.manifest_sha256)

      await container.projection.rebuild({ workspaceId: prep.defaultWorkspaceId, documentVersionId: dvB.id as never })
      const dbB3 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const liveB = (dbB3.prepare("select title from item_version where document_version_id = ? and status = 'live' order by page_no").all(dvB.id) as { title: string }[]).map((r) => r.title)
      dbB3.close()
      expect(liveB).toEqual(["BudgetCommittedP1", "BudgetOldP2"])
    } finally {
      await container.close()
    }
  })

  it("preserves existing live items and emits warning when provider refuses a page during Re-read", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pass3-r4-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["Refusal Page One", "Refusal Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "PreRefuseAlpha", title_printed: true, summary: "Old p1", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 2) {
        return makeStage1OkOutcome([
          { kind: "table", title: "PreservedBetaTable", title_printed: true, summary: "Keep p2", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
        ])
      }
      if (callNo === 3) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "PostRefuseAlpha", title_printed: true, summary: "New p1", key_figures: ["3"], box_2d: [100, 100, 400, 700] },
        ])
      }
      return {
        kind: "ok",
        payload: { blockReason: "SAFETY", finishReason: "SAFETY" },
        actualModel: "google/gemini-2.5-flash-lite",
        actualProvider: "Google",
        inputTokens: 100,
        outputTokens: 0,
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
      await uploadPdfViaHttp({ container, filename: "refusal-reread.pdf", bytes: pdf, idempotencyKey: "pass3-r4-refusal-reread-1" })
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
      const p2 = db2.prepare("select status from page where document_version_id = ? and page_no = 2").get(dv.id) as { status: string }
      const p2Live = db2
        .prepare("select title from item_version where document_version_id = ? and page_no = 2 and status = 'live'")
        .all(dv.id) as { title: string }[]
      const warnEvents = db2
        .prepare("select detail_json from job_event where job_id = ? and stage = 'job.warning'")
        .all(retryBody.jobId) as { detail_json: string }[]
      db2.close()

      expect(p2.status).toBe("ok")
      expect(p2Live.map((r) => r.title)).toEqual(["PreservedBetaTable"])
      expect(warnEvents.some((e) => e.detail_json.includes('"page":2'))).toBe(true)

      expect(await searchTitles(dispatch, "PostRefuseAlpha")).toEqual(["PostRefuseAlpha"])
      expect(await searchTitles(dispatch, "PreRefuseAlpha")).toEqual([])
      expect(await searchTitles(dispatch, "PreservedBetaTable")).toEqual(["PreservedBetaTable"])
    } finally {
      await container.close()
    }
  })

  it("reconciles exhausted final lease expiry out of reading into failed without demoting published versions", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pass3-r5-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-31T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    await prepareDataRoot(dir, { clock })

    const pdfA = generateDistinctPagesPdf(["Lease Expiry Unpub Page"])
    const pdfB = generateDistinctPagesPdf(["Lease Expiry Pub Page"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfA), ["Lease Expiry Unpub Page"]],
      [sha256Hex(pdfB), ["Lease Expiry Pub Page"]],
    ])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        { kind: "chart", title: "Published Lease Chart", title_printed: true, summary: "Ok", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ]),
    )

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      // 1. Unpublished extracting version whose job expires on final attempt -> MUST become failed + emit job.dead
      await uploadPdfViaHttp({ container, filename: "lease-expire-unpub.pdf", bytes: pdfA, idempotencyKey: "lease-unpub-00000001" })
      await drainWorkerJobs(container, 1)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"))
      const dvA = db1.prepare("select id, document_id from document_version where pdf_sha256 = ?").get(sha256Hex(pdfA)) as { id: string; document_id: string }
      const jobA = db1.prepare("select id, max_attempts from job where type = 'ingest.extract_version' and json_extract(payload_json, '$.documentVersionId') = ?").get(dvA.id) as { id: string; max_attempts: number }
      const expiredIso = new Date(nowMs - 1_000).toISOString()
      db1.prepare("update document_version set state = 'extracting' where id = ?").run(dvA.id)
      db1.prepare("update inbox_item set state = 'ingesting' where document_version_id = ?").run(dvA.id)
      db1.prepare("update job set state = 'leased', lease_owner = 'dead-worker', lease_expires_at = ?, attempts = ? where id = ?").run(expiredIso, jobA.max_attempts, jobA.id)
      db1.close()

      const reapedA = await container.sqliteJobs?.reapExpired()
      expect(reapedA).toBe(1)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const jobAAfter = db2.prepare("select state from job where id = ?").get(jobA.id) as { state: string }
      const dvAAfter = db2.prepare("select state from document_version where id = ?").get(dvA.id) as { state: string }
      const deadEvents = db2.prepare("select stage from job_event where job_id = ? and stage = 'job.dead'").all(jobA.id) as { stage: string }[]
      db2.close()

      expect(jobAAfter.state).toBe("dead")
      expect(dvAAfter.state).toBe("failed")
      expect(deadEvents).toHaveLength(1)

      const libRes = (await (await dispatch(new Request("http://127.0.0.1:3000/v1/library", { headers: authHeaders() }))).json()) as {
        data: { locator: string; displayState: string }[]
      }
      expect(libRes.data.find((d) => d.locator === "lease-expire-unpub.pdf")?.displayState).toBe("failed")

      // 2. Published version with live-retry job expiring on final attempt -> stays published!
      await uploadPdfViaHttp({ container, filename: "lease-expire-pub.pdf", bytes: pdfB, idempotencyKey: "lease-pub-0000000002" })
      await drainWorkerJobs(container)

      const db3 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvB = db3.prepare("select id, document_id from document_version where pdf_sha256 = ?").get(sha256Hex(pdfB)) as { id: string; document_id: string }
      db3.close()

      const retryB = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dvB.document_id}/versions/${dvB.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryB.status).toBe(202)
      const { jobId: retryJobB } = (await retryB.json()) as { jobId: string }

      const db4 = new BetterSqlite3(path.join(dir, "catalog.db"))
      const maxAttB = (db4.prepare("select max_attempts from job where id = ?").get(retryJobB) as { max_attempts: number }).max_attempts
      db4.prepare("update job set state = 'leased', lease_owner = 'dead-worker-2', lease_expires_at = ?, attempts = ? where id = ?").run(expiredIso, maxAttB, retryJobB)
      db4.close()

      nowMs += 1_000
      const reapedB = await container.sqliteJobs?.reapExpired()
      expect(reapedB).toBe(1)

      const db5 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvBAfter = db5.prepare("select state from document_version where id = ?").get(dvB.id) as { state: string }
      db5.close()
      expect(dvBAfter.state).toBe("published")
    } finally {
      await container.close()
    }
  })
})
