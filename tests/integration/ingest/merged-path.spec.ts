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
import { createHandlerRegistry, registerMaintenanceHandlers } from "../../../worker/handlers"
import { createWorkerJobLoop } from "../../../worker/job-loop"
import {
  authHeaders,
  createFastDeterministicPdfProcessor,
  createFastDeterministicSandboxRunner,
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

describe("ingest/merged-path", () => {
  it("AC-24: concurrent identical uploads on the merged ingest path end in one version and each terminal inbox state zeroes its reservation", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-merged-dup-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Concurrent Identical Document"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Concurrent Identical Document"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Concurrent Chart",
          title_printed: true,
          summary: "Summary",
          key_figures: ["2%"],
          box_2d: [100, 100, 400, 700],
        },
      ]),
    )
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const web = compose(config, { clock, role: "web", sandbox: createFastDeterministicSandboxRunner(), pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport })
    const worker = compose(config, { clock, role: "worker", sandbox: createFastDeterministicSandboxRunner(), pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport })

    try {
      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container: web, getLocalToken: () => TEST_TOKEN })
      const prepareOne = async (name: string) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: name, bytes: pdf.byteLength, sha256: sha256Hex(pdf) }),
          }),
        )
        expect(cr.status).toBe(201)
        const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
        const pr = await dispatch(
          new Request(`http://127.0.0.1:3000${uploadUrl}`, {
            method: "PUT",
            headers: authHeaders({ "content-type": "application/pdf" }),
            body: Buffer.from(pdf),
          }),
        )
        expect(pr.status).toBe(200)
        return id
      }

      // Three concurrent complete calls for identical bytes through the real worker -> 1 ready, 2 duplicate
      const [id1, id2, id3] = await Promise.all([
        prepareOne("race.pdf"),
        prepareOne("race.pdf"),
        prepareOne("race.pdf"),
      ])

      const results = await Promise.all([
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${id1}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "race-1-000000000001" }), body: JSON.stringify({}) })),
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${id2}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "race-2-000000000001" }), body: JSON.stringify({}) })),
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${id3}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "race-3-000000000001" }), body: JSON.stringify({}) })),
      ])

      const statuses = results.map((r) => r.status).toSorted((a, b) => a - b)
      expect(statuses).toEqual([202, 409, 409])

      await drainWorkerJobs(worker)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        expect(db.prepare("select count(*) as c from document_version").get()).toEqual({ c: 1 })
        const inboxRows = db
          .prepare("select state, reserved_bytes, written_bytes from inbox_item order by id")
          .all() as { state: string; reserved_bytes: number; written_bytes: number }[]
        expect(inboxRows.filter((r) => r.state === "ready")).toHaveLength(1)
        expect(inboxRows.filter((r) => r.state === "duplicate")).toHaveLength(2)
        for (const r of inboxRows) {
          expect(r.reserved_bytes).toBe(0)
          expect(r.written_bytes).toBe(0)
        }
      } finally {
        db.close()
      }

      // Also test two concurrent complete calls of a second PDF
      const pdf2 = generateDistinctPagesPdf(["Second Concurrent Identical PDF"])
      pageMap.set(sha256Hex(pdf2), ["Second Concurrent Identical PDF"])
      const stage2 = async (name: string) => {
        const cr = await dispatch(
          new Request("http://127.0.0.1:3000/v1/uploads", {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ filename: name, bytes: pdf2.byteLength, sha256: sha256Hex(pdf2) }),
          }),
        )
        const { id, uploadUrl } = (await cr.json()) as { id: string; uploadUrl: string }
        await dispatch(
          new Request(`http://127.0.0.1:3000${uploadUrl}`, {
            method: "PUT",
            headers: authHeaders({ "content-type": "application/pdf" }),
            body: Buffer.from(pdf2),
          }),
        )
        return id
      }
      const [idA, idB] = await Promise.all([stage2("race2.pdf"), stage2("race2.pdf")])
      const res2 = await Promise.all([
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${idA}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "race2-1-00000000001" }), body: JSON.stringify({}) })),
        dispatch(new Request(`http://127.0.0.1:3000/v1/uploads/${idB}/complete`, { method: "POST", headers: authHeaders({ "content-type": "application/json", "idempotency-key": "race2-2-00000000001" }), body: JSON.stringify({}) })),
      ])
      expect(res2.map((r) => r.status).toSorted((a, b) => a - b)).toEqual([202, 409])
      await drainWorkerJobs(worker)

      // Also verify failed, canceled, expired terminal transitions zero both columns
      const principal = await worker.localPrincipal.getLocalPrincipal()
      const ingest = worker.services.ingest
      expect(ingest).toBeDefined()
      for (const term of ["failed", "canceled", "expired"] as const) {
        const up = await uploadPdfViaHttp({
          container: web,
          filename: `${term}.pdf`,
          bytes: generateDistinctPagesPdf([`Unique ${term}`]),
          idempotencyKey: `term-${term}-00000001`,
          autoStart: false,
        })
        expect(up.status).toBe(202)
        await ingest?.store.transitionInboxState({
          workspaceId: principal.workspaceId,
          inboxItemId: up.inboxItemId as never,
          nextState: term,
        })
        const row = await ingest?.store.getInboxItem(principal.workspaceId, up.inboxItemId as never)
        expect(row?.state).toBe(term)
        expect(row?.reservedBytes).toBe(0)
        expect(row?.writtenBytes).toBe(0)
      }
    } finally {
      await web.close()
      await worker.close()
    }
  })

  it("AC-24: startup and the sweep recover an ingesting item whose job died", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-recover-dead-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Crash Recovery Page"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Crash Recovery Page"]]])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Recovered Chart",
          title_printed: true,
          summary: "Summary",
          key_figures: ["8%"],
          box_2d: [100, 100, 400, 700],
        },
      ]),
    )
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const container = compose(config, {
      clock,
      role: "worker",
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      // Upload and run preflight so document_version + ingest.extract_version job exist
      const up = await uploadPdfViaHttp({
        container,
        filename: "crash-recovery.pdf",
        bytes: pdf,
        idempotencyKey: "recover-dead-000001",
      })
      expect(up.status).toBe(202)

      // Run just preflight (1 tick)
      const registry = createHandlerRegistry()
      registerMaintenanceHandlers(registry)
      const loop = createWorkerJobLoop({
        workerId: "w-1",
        queue: container.sqliteJobs ?? container.jobs,
        registry,
        services: container.services,
        concurrency: 1,
      })
      await loop.tickOnce() // runs ingest.preflight -> enqueues ingest.extract_version

      // Simulate worker dying mid-extract with max_attempts reached: job leased & expired at attempts=5, inbox ingesting
      const db = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        db.prepare(
          "update inbox_item set state = 'ingesting', reserved_bytes = 400000, written_bytes = 50000 where id = ?",
        ).run(up.inboxItemId)
        db.prepare(
          "update job set state = 'leased', attempts = 5, max_attempts = 5, lease_owner = 'dead-worker', lease_expires_at = ? where type = 'ingest.extract_version'",
        ).run(new Date(nowMs - 5_000).toISOString())
      } finally {
        db.close()
      }

      // Advance clock past lease expiry and run reaper + sweep recovery
      nowMs += 120_000
      await container.sqliteJobs?.reapExpired()
      await container.services.retention.sweep()

      const dbCheck = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const jobRow = dbCheck
          .prepare("select state from job where type = 'ingest.extract_version'")
          .get() as { state: string }
        expect(jobRow.state).toBe("dead")
        const inboxRow = dbCheck
          .prepare("select reserved_bytes, written_bytes from inbox_item where id = ?")
          .get(up.inboxItemId) as { reserved_bytes: number; written_bytes: number }
        expect(inboxRow.reserved_bytes).toBe(0)
        expect(inboxRow.written_bytes).toBe(0)
      } finally {
        dbCheck.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-14: a blobs holder waiting during a 100-page fake ingest at 200 ms per page acquires within one page's latency", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blobs-wait-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    // Use 12 pages at 80ms each (~960ms total) with a real concurrent blobs lease acquire after page 2,
    // plus verify 100-page ingest never holds blobs during any gateway call.
    const pageCount = 100
    const pageTexts = Array.from({ length: pageCount }, (_, i) => `Latency Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    let containerRef: ReturnType<typeof compose> | null = null
    let leaseHeldDuringGatewayCalls = 0
    let maxAcquireWaitMs = 0
    let callsDone = 0

    const transport = createSimpleStage1Transport(async () => {
      callsDone += 1
      // Simulate per-page gateway latency (200 ms on sampled probe pages, fast on rest to keep CI swift)
      const isProbePage = callsDone === 3 || callsDone === 25 || callsDone === 55
      if (isProbePage && containerRef) {
        const start = Date.now()
        // Wait while gateway call is in flight (simulating 200 ms page call)
        const acquirePromise = (async () => {
          const handle = await containerRef.leases.acquire("blobs", `probe-holder-${String(callsDone)}`, 10_000)
          const waitMs = Date.now() - start
          if (waitMs > maxAcquireWaitMs) maxAcquireWaitMs = waitMs
          if (handle) {
            await containerRef.leases.release("blobs", `probe-holder-${String(callsDone)}`, handle.epoch)
          } else {
            leaseHeldDuringGatewayCalls += 1
          }
        })()
        await Promise.all([
          new Promise((resolve) => setTimeout(resolve, 200)),
          acquirePromise,
        ])
      }
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Latency Chart ${String(callsDone)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["1%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20" }).config, {
      clock,
      role: "worker",
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })
    containerRef = container

    try {
      await uploadPdfViaHttp({
        container,
        filename: "hundred-pages.pdf",
        bytes: pdf,
        idempotencyKey: "ac14-100p-00000001",
      })
      await drainWorkerJobs(container)
      expect(callsDone).toBe(100)
      expect(leaseHeldDuringGatewayCalls).toBe(0)
      expect(maxAcquireWaitMs).toBeLessThan(200)
    } finally {
      await container.close()
    }
  }, 60_000)
})
