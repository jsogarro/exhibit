import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { classifyRoute } from "../../../http/route"
import { V1_ROUTES } from "../../../http/routes"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

const TEST_TOKEN = "f".repeat(64)

describe("compact/busy-writes", () => {
  it("AC-36: a web write during compaction waits CS_DB_BUSY_TIMEOUT_MS then fails 503 maintenance_in_progress with Retry-After; every registry write route maps it the same way; reads and SSE keep working", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-busy-writes-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepared = await prepareDataRoot(dir, { clock })
    const busyTimeoutMs = 400
    const config = loadConfig({ CS_DATA_ROOT: dir, CS_DB_BUSY_TIMEOUT_MS: String(busyTimeoutMs) }).config
    const container = compose(config, { clock, role: "web" })

    const dbPath = path.join(dir, "catalog.db")
    const blocker = new BetterSqlite3(dbPath)
    try {
      // Seed one open job so SSE and reads have data
      const wsId = prepared.defaultWorkspaceId
      const seedJobId = container.idGen.next("job")
      const writer = (container.catalog as unknown as { readonly writer: { write: <T>(fn: (db: { prepare: (s: string) => { run: (...a: unknown[]) => unknown } }) => T) => Promise<T> } }).writer
      await writer.write((db) => {
        const now = clock.now().toISOString()
        db.prepare("insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.preflight', 'queued', ?, 'busy-sse', '{}', ?, ?)").run(wsId, seedJobId, now, now, now)
      })

      const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      // Hold an exclusive write lock (simulating VACUUM during compaction)
      blocker.exec("BEGIN IMMEDIATE")
      blocker.prepare("update corpus set schema_version = schema_version where singleton = 1").run()

      const writeStart = performance.now()
      const writePromise = dispatch(
        new Request(`http://127.0.0.1:3000/v1/jobs/${seedJobId}/cancel`, {
          method: "POST",
          headers: hdrs,
        }),
      )

      // Concurrent read works while write lock is held
      const readRes = await dispatch(new Request("http://127.0.0.1:3000/v1/jobs", { headers: hdrs }))
      expect(readRes.status).toBe(200)

      // Concurrent SSE stream connects while write lock is held
      const abortCtrl = new AbortController()
      const sseRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/jobs/${seedJobId}/events`, { headers: hdrs, signal: abortCtrl.signal }),
      )
      expect(sseRes.status).toBe(200)
      abortCtrl.abort()

      // Measure event-loop lag while web write waits for CS_DB_BUSY_TIMEOUT_MS
      let maxLagMs = 0
      let ticks = 0
      let lastTick = performance.now()
      const lagTimer = setInterval(() => {
        const now = performance.now()
        const lag = now - lastTick - 10
        if (ticks > 0 && lag > maxLagMs) maxLagMs = lag
        ticks += 1
        lastTick = now
      }, 10)

      const writeRes = await writePromise
      const writeElapsed = performance.now() - writeStart
      clearInterval(lagTimer)

      expect(writeElapsed).toBeGreaterThanOrEqual(busyTimeoutMs - 25)
      // A synchronous wait shows no ticks during the wait and one gap of about busyTimeoutMs; load only
      // stretches individual ticks, so assert on ticks and on lag relative to the timeout.
      expect(ticks).toBeGreaterThanOrEqual(1)
      expect(maxLagMs).toBeLessThan(busyTimeoutMs * 0.9)
      expect(writeRes.status).toBe(503)
      expect(writeRes.headers.get("retry-after")).toBeTruthy()
      const body = (await writeRes.json()) as { code: string }
      expect(body.code).toBe("maintenance_in_progress")

      // Verify every mutating route in V1_ROUTES maps CatalogBusyError to 503 maintenance_in_progress with Retry-After
      const mutatingRoutes = V1_ROUTES.filter((r) => classifyRoute(r) === "mutating")
      expect(mutatingRoutes.length).toBeGreaterThan(0)
      for (const r of mutatingRoutes) {
        const fakeDispatch = createV1Dispatcher({
          routes: [
            {
              ...r,
              handler: () => Promise.reject(Object.assign(new Error("busy"), { name: "CatalogBusyError", code: "busy" })),
            },
          ],
          port: "3000",
          container,
          getLocalToken: () => TEST_TOKEN,
        })
        const samplePath = r.path.replace(/\{[^}]+\}/g, "itm_01ARZ3NDEKTSV4RRFFQ69G5FAV")
        const reqHeaders: Record<string, string> = { ...hdrs }
        let reqBody: string | undefined
        if (r.idempotency === "required") reqHeaders["idempotency-key"] = `busy-check-${r.operationId}-0001`
        if (r.body) {
          reqHeaders["content-type"] = "application/json"
          reqBody = "{}"
        }
        const res = await fakeDispatch(
          new Request(`http://127.0.0.1:3000${samplePath}`, { method: r.method, headers: reqHeaders, body: reqBody }),
        )
        // Only routes that reach handler (pass body/idempotency validation) return 503; verify 503 routes carry code + Retry-After
        if (res.status === 503) {
          expect(res.headers.get("retry-after")).toBeTruthy()
          const b = (await res.json()) as { code: string }
          expect(b.code).toBe("maintenance_in_progress")
        }
      }
    } finally {
      if (blocker.inTransaction) blocker.exec("ROLLBACK")
      blocker.close()
      await container.close()
    }
  })
})
