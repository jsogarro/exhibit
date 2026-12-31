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

describe("ingest/closeout-approval-version-guards", () => {
  it("rejects retry on waiting (needs_approval), rejected/canceled, and null-budget versions with zero gateway calls", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-f1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Unapproved Spending Guard Page 1"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Unapproved Spending Guard Page 1"]]])
    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Guard Chart",
          title_printed: true,
          summary: "Summary",
          key_figures: ["1%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "0.0001", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })
    const dispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      port: "3000",
      container,
      getLocalToken: () => TEST_TOKEN,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "waiting-doc.pdf",
        bytes: pdf,
        idempotencyKey: "f1-waiting-0000001",
        autoStart: false,
      })
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)

      const dbRead = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const dv = dbRead
        .prepare("select id, document_id, state, budget_micros from document_version limit 1")
        .get() as { id: string; document_id: string; state: string; budget_micros: number | null }
      dbRead.close()
      expect(dv.state).toBe("received")
      expect(dv.budget_micros).toBeNull()

      // 1. Retry on waiting (received / needs_approval) version must return 409 and incur zero calls
      const retryWaiting = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryWaiting.status).toBe(409)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)

      // 2. Cancel the waiting version -> rejected; retry must return 409, leave state rejected, and incur zero calls
      const cancelRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/cancel`, {
          method: "POST",
          headers: authHeaders(),
        }),
      )
      expect(cancelRes.status).toBe(200)

      const retryRejected = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRejected.status).toBe(409)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)

      const dbCheck = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const afterCancel = dbCheck
        .prepare("select state from document_version where id = ?")
        .get(dv.id) as { state: string }
      dbCheck.close()
      expect(afterCancel.state).toBe("rejected")

      // 3. Even if a published/failed row somehow had budget_micros=NULL, retry must refuse unbounded null budget
      const dbMut = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        dbMut.prepare("update document_version set state = 'failed', budget_micros = null where id = ?").run(dv.id)
      } finally {
        dbMut.close()
      }
      const retryNullBudget = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryNullBudget.status).toBe(409)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)

      // 4. Budget-paused (needs_review: staged with budget_exceeded blocker) cannot bypass /reapprove via /retry
      const dbPause = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        dbPause
          .prepare("update document_version set state = 'staged', budget_micros = 100000, publish_blockers_json = ? where id = ?")
          .run(JSON.stringify([{ code: "budget_exceeded", message: "Budget exceeded" }]), dv.id)
      } finally {
        dbPause.close()
      }
      const retryPaused = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryPaused.status).toBe(409)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(0)
    } finally {
      await container.close()
    }
  })

  it("rejects over-ceiling retry/approval with zero calls and distinguishes approved-then-canceled (failed/retryable) from unapproved-rejected", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-m1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfOver = generateDistinctPagesPdf(["Over Ceiling Doc Page 1", "Over Ceiling Doc Page 2"])
    const pdfApproved = generateDistinctPagesPdf(["Approved Then Canceled Page 1"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfOver), ["Over Ceiling Doc Page 1", "Over Ceiling Doc Page 2"]],
      [sha256Hex(pdfApproved), ["Approved Then Canceled Page 1"]],
    ])
    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome([
        { kind: "chart", title: `Chart ${String(gatewayCalls)}`, title_printed: true, summary: "Summary", key_figures: ["1%"], box_2d: [100, 100, 400, 700] },
      ])
    })

    // Ceiling = $0.001 so 2-page over-ceiling doc exceeds ceiling; then test approved-then-canceled under normal ceiling
    const containerOver = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "0.0001", CS_INGEST_MAX_USD_PER_DOCUMENT: "0.001", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatchOver = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: containerOver, getLocalToken: () => TEST_TOKEN })
    try {
      const upOver = await uploadPdfViaHttp({ container: containerOver, filename: "over-ceiling.pdf", bytes: pdfOver, idempotencyKey: "m1-over-ceiling-0001" })
      expect(upOver.status).toBe(202)
      await drainWorkerJobs(containerOver)
      expect(gatewayCalls).toBe(0)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const overDv = db.prepare("select id, document_id from document_version limit 1").get() as { id: string; document_id: string }
      db.close()

      const startOver = await dispatchOver(new Request(`http://127.0.0.1:3000/v1/documents/${overDv.document_id}/versions/${overDv.id}/start`, { method: "POST", headers: authHeaders() }))
      expect(startOver.status).toBe(422)
      const retryOver = await dispatchOver(
        new Request(`http://127.0.0.1:3000/v1/documents/${overDv.document_id}/versions/${overDv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryOver.status).toBe(409)
      await drainWorkerJobs(containerOver)
      expect(gatewayCalls).toBe(0)
    } finally {
      await containerOver.close()
    }

    // Approved-then-canceled queued version transitions to failed (not rejected) and remains retryable with its approved budget
    const containerOk = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatchOk = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: containerOk, getLocalToken: () => TEST_TOKEN })
    try {
      const upApp = await uploadPdfViaHttp({ container: containerOk, filename: "approved-cancel.pdf", bytes: pdfApproved, idempotencyKey: "m1-approved-can-0001" })
      expect(upApp.status).toBe(202)
      await drainWorkerJobs(containerOk, 1) // preflight only -> queued with approved budget
      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const appDv = db.prepare("select id, document_id, state, budget_micros from document_version where pdf_sha256 = ?").get(sha256Hex(pdfApproved)) as { id: string; document_id: string; state: string; budget_micros: number | null }
      db.close()
      expect(appDv.state).toBe("queued")
      expect(appDv.budget_micros).toBeGreaterThan(0)

      const cancelApp = await dispatchOk(new Request(`http://127.0.0.1:3000/v1/documents/${appDv.document_id}/versions/${appDv.id}/cancel`, { method: "POST", headers: authHeaders() }))
      expect(cancelApp.status).toBe(200)
      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const afterState = dbAfter.prepare("select state from document_version where id = ?").get(appDv.id) as { state: string }
      dbAfter.close()
      expect(afterState.state).toBe("failed")

      const retryApp = await dispatchOk(
        new Request(`http://127.0.0.1:3000/v1/documents/${appDv.document_id}/versions/${appDv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryApp.status).toBe(202)
      await drainWorkerJobs(containerOk)
      expect(gatewayCalls).toBe(1)
    } finally {
      await containerOk.close()
    }
  })

  it("rejects approving an already-published version and allows approving only the awaiting newer version", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-f2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfV1 = generateDistinctPagesPdf(["Version One Published Content"])
    const pdfV2 = generateDistinctPagesPdf(["Version Two Updated Content"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["Version One Published Content"]],
      [sha256Hex(pdfV2), ["Version Two Updated Content"]],
    ])
    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Version Chart ${String(gatewayCalls)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["2%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })
    const dispatch = createV1Dispatcher({
      routes: V1_ROUTES,
      port: "3000",
      container,
      getLocalToken: () => TEST_TOKEN,
    })

    try {
      const up1 = await uploadPdfViaHttp({
        container,
        filename: "report.pdf",
        bytes: pdfV1,
        idempotencyKey: "f2-v1-upload-0000001",
      })
      expect(up1.status).toBe(202)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(1)

      // Upload v2 at same filename with autoStart: false -> waiting for approval
      const up2 = await uploadPdfViaHttp({
        container,
        filename: "report.pdf",
        bytes: pdfV2,
        idempotencyKey: "f2-v2-upload-0000002",
        autoStart: false,
      })
      expect(up2.status).toBe(202)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(1)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const versions = db
        .prepare("select id, document_id, version_no, state from document_version order by version_no asc")
        .all() as { id: string; document_id: string; version_no: number; state: string }[]
      db.close()
      expect(versions).toHaveLength(2)
      const [v1, v2] = versions
      expect(v1.state).toBe("published")
      expect(v2.state).toBe("received")

      // Calling /start on already-published v1 must return 409 and NOT reset v1 to queued
      const badStart = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${v1.document_id}/versions/${v1.id}/start`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(badStart.status).toBe(409)

      const dbAfterBad = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const v1After = dbAfterBad
        .prepare("select state from document_version where id = ?")
        .get(v1.id) as { state: string }
      dbAfterBad.close()
      expect(v1After.state).toBe("published")

      // Calling /start on awaiting v2 must succeed (202) and publish v2
      const goodStart = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${v2.document_id}/versions/${v2.id}/start`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(goodStart.status).toBe(202)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(2)
    } finally {
      await container.close()
    }
  })
})
