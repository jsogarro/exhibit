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

describe("ingest/closeout-job-safety", () => {
  it("rejects retry with 409 while an extract job is queued or draining a cancel, then succeeds once drained", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m1m2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["Race Page One", "Race Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    let targetDocId = ""
    let targetDvId = ""
    let dispatchRef: ReturnType<typeof createV1Dispatcher> | null = null
    let retryWhileDrainingStatus: number | null = null

    const transport = createSimpleStage1Transport(async () => {
      callNo += 1
      if (callNo === 1 && dispatchRef && targetDocId && targetDvId) {
        const cancelRes = await dispatchRef(
          new Request(`http://127.0.0.1:3000/v1/documents/${targetDocId}/versions/${targetDvId}/cancel`, {
            method: "POST",
            headers: authHeaders(),
          }),
        )
        expect(cancelRes.status).toBe(200)
        const retryDuringDrain = await dispatchRef(
          new Request(`http://127.0.0.1:3000/v1/documents/${targetDocId}/versions/${targetDvId}/retry`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({}),
          }),
        )
        retryWhileDrainingStatus = retryDuringDrain.status
      }
      return makeStage1OkOutcome([
        { kind: "chart", title: `Race Chart ${String(callNo)}`, title_printed: true, summary: "Race", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
    dispatchRef = dispatch

    try {
      const up = await uploadPdfViaHttp({ container, filename: "race-cancel.pdf", bytes: pdf, idempotencyKey: "m1m2-race-cancel-0001" })
      expect(up.status).toBe(202)
      // Preflight only -> extract job is now queued
      await drainWorkerJobs(container, 1)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db1.close()
      targetDocId = dv.document_id
      targetDvId = dv.id

      const retryWhileQueued = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryWhileQueued.status).toBe(409)

      await drainWorkerJobs(container)
      expect(retryWhileDrainingStatus).toBe(409)

      // After the canceled job finishes draining, retry succeeds and publishes cleanly
      const retryAfterDrain = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryAfterDrain.status).toBe(202)
      await drainWorkerJobs(container)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvEnd = db2.prepare("select state from document_version where id = ?").get(dv.id) as { state: string }
      db2.close()
      expect(dvEnd.state).toBe("published")
    } finally {
      await container.close()
    }
  })

  it("re-enqueues ingest.publish_version after a prior terminal publish job so retry publishes the version", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m3-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["M3 Publish Retry Page"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["M3 Publish Retry Page"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        { kind: "chart", title: "M3 Chart", title_printed: true, summary: "Summary", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ]),
    )

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "m3-pub.pdf", bytes: pdf, idempotencyKey: "m3-publish-retry-0001" })
      expect(up.status).toBe(202)
      // Run preflight (1) + extract_version (2), leaving ingest.publish_version queued
      await drainWorkerJobs(container, 2)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id, state from document_version limit 1").get() as { id: string; document_id: string; state: string }
      db1.close()
      expect(dv.state).toBe("staged")

      // Cancel queued publish job -> publish:{dv} key is now terminal ('canceled')
      const cancelRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/cancel`, {
          method: "POST",
          headers: authHeaders(),
        }),
      )
      expect(cancelRes.status).toBe(200)

      // Retry must enqueue a fresh publish job and transition to published
      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      await drainWorkerJobs(container)

      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvEnd = db2.prepare("select state from document_version where id = ?").get(dv.id) as { state: string }
      db2.close()
      expect(dvEnd.state).toBe("published")
    } finally {
      await container.close()
    }
  })

  it("charges retries against the version's remaining approved budget and rejects retry once budget is exhausted", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m5-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pages = ["M5 Budget Cap Page One", "M5 Budget Cap Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    // Budget = 1.25 * (2 * 20_000) = 50_000 micros; 2 calls at $0.025 = 50_000 micros spent -> 0 remaining.
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome(
        [{ kind: "chart", title: "Cap Chart", title_printed: true, summary: "Summary", key_figures: ["1"], box_2d: [100, 100, 400, 700] }],
        { costUsd: 0.025 },
      ),
    )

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
      const up = await uploadPdfViaHttp({ container, filename: "m5-cap.pdf", bytes: pdf, idempotencyKey: "m5-budget-cap-000001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = db1.prepare("select id, document_id, state from document_version limit 1").get() as { id: string; document_id: string; state: string }
      db1.close()
      expect(dv.state).toBe("published")

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(409)
    } finally {
      await container.close()
    }
  })

  it("marks staged version failed on terminal ingest.publish_version failure, allows report..final.pdf uploads, and blocks staged crops", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-lows-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Low Checks Page"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Low Checks Page"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        { kind: "chart", title: "Staged Chart", title_printed: true, summary: "Summary", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ]),
    )

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      {
        clock,
        role: "worker",
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: transport,
        onPublishCrash: (point) => {
          if (point === "after_index_write") {
            throw Object.assign(new Error("Fatal publish error"), { code: "publish_fatal", retryable: false })
          }
        },
      },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      // L3: report..final.pdf is accepted; '.' and '..' remain rejected
      for (const badName of [".", ".."]) {
        const badRes = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: badName, bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
          }),
        )
        expect(badRes.status).toBe(400)
      }

      const up = await uploadPdfViaHttp({ container, filename: "report..final.pdf", bytes: pdf, idempotencyKey: "lows-double-dot-0001" })
      expect(up.status).toBe(202)
      // Run preflight (1) + extract_version (2) -> item_version is staged
      await drainWorkerJobs(container, 2)

      const db1 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const stagedItem = db1.prepare("select id, item_id, document_version_id from item_version where status = 'staged' limit 1").get() as {
        id: string
        item_id: string
        document_version_id: string
      }
      db1.close()

      // L4: staged item version crop MUST NOT be served by ?version=
      const cropRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${stagedItem.item_id}/export?format=png&view=crop&version=${stagedItem.id}`, {
          headers: authHeaders(),
        }),
      )
      expect(cropRes.status).toBe(404)

      // L1: terminal ingest.publish_version failure transitions staged version to failed
      await drainWorkerJobs(container)
      const db2 = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dvEnd = db2.prepare("select state from document_version where id = ?").get(stagedItem.document_version_id) as { state: string }
      db2.close()
      expect(dvEnd.state).toBe("failed")
    } finally {
      await container.close()
    }
  })
})
