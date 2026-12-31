import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"
import { z } from "zod"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { CatalogBusyError } from "../../../core/adapters/catalog-sqlite/writer"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { TAKEOVER_AGE_MS } from "../../../http/idempotency"
import { route } from "../../../http/route"

const TEST_TOKEN = "a".repeat(64)

async function createTestHarness(initialMs = Date.parse("2026-12-24T12:00:00.000Z")) {
  let nowMs = initialMs
  const clock = { now: () => new Date(nowMs) }
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-idem-"))
  await prepareDataRoot(dir, { clock })
  const config = loadConfig({ CS_DATA_ROOT: dir }).config
  const idGen = createNodeIdGen(clock)
  const store = createSqliteCatalogStore({
    dbPath: path.join(dir, "catalog.db"),
    clock,
    idGen,
  })
  const container = compose(config, { clock, idGen, catalog: store })
  return {
    dir,
    clock,
    advanceMs: (ms: number) => {
      nowMs += ms
    },
    store,
    container,
    cleanup: async () => {
      await container.close()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe("http/idempotency", () => {
  it("AC-47: same key and body creates one job and replays with Idempotent-Replayed: true", async () => {
    const h = await createTestHarness()
    try {
      let executions = 0
      const enqueueRoute = route({
        method: "POST",
        path: "/v1/_test/jobs",
        operationId: "testEnqueueJob",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.job.enqueue",
        idempotency: "required",
        body: z.object({ label: z.string() }),
        response: z.object({ jobId: z.string() }),
        handler: async ({ body, tx }) => {
          executions += 1
          const result = await tx(async (catalogTx, scope) => {
            const enqueued = await catalogTx.jobs.enqueue({
              type: "test.work",
              idempotencyKey: `work:${body.label}:${String(executions)}`,
              payloadJson: JSON.stringify({ label: body.label }),
            })
            await catalogTx.audit.append(scope, {
              action: "test.job.enqueue",
              targetType: "job",
              targetId: enqueued.job.id,
              detailsJson: JSON.stringify({ jobId: enqueued.job.id }),
            })
            return { jobId: enqueued.job.id }
          })
          return { status: 202, body: result }
        },
      })

      const dispatch = createV1Dispatcher({
        routes: [enqueueRoute],
        port: "3000",
        container: h.container,
        getLocalToken: () => TEST_TOKEN,
      })

      const headers = {
        host: "127.0.0.1:3000",
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
        "idempotency-key": "idem-test-0000000001",
      }
      const payload = JSON.stringify({ label: "alpha" })

      const r1 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/jobs", { method: "POST", headers, body: payload }),
      )
      expect(r1.status).toBe(202)
      expect(r1.headers.get("idempotent-replayed")).toBeNull()
      const b1 = (await r1.json()) as { readonly jobId: string }

      const r2 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/jobs", { method: "POST", headers, body: payload }),
      )
      expect(r2.status).toBe(202)
      expect(r2.headers.get("idempotent-replayed")).toBe("true")
      const b2 = (await r2.json()) as { readonly jobId: string }
      expect(b2).toEqual(b1)
      expect(executions).toBe(1)

      const jobCount = h.store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from job").get() as { c: number }).c,
      )
      expect(jobCount).toBe(1)
    } finally {
      await h.cleanup()
    }
  })

  it("AC-47: same key with a different body is 422; parallel duplicates execute once", async () => {
    const h = await createTestHarness()
    try {
      let executions = 0
      const workRoute = route({
        method: "POST",
        path: "/v1/_test/work",
        operationId: "testWork",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.work",
        idempotency: "required",
        body: z.object({ label: z.string() }),
        response: z.object({ jobId: z.string() }),
        handler: async ({ body, tx }) => {
          executions += 1
          await new Promise((resolve) => setTimeout(resolve, 25))
          const out = await tx(async (catalogTx, scope) => {
            const enq = await catalogTx.jobs.enqueue({
              type: "test.parallel",
              idempotencyKey: `par:${body.label}:${String(executions)}`,
              payloadJson: "{}",
            })
            await catalogTx.audit.append(scope, {
              action: "test.work",
              targetType: "job",
              targetId: enq.job.id,
              detailsJson: JSON.stringify({ jobId: enq.job.id }),
            })
            return { jobId: enq.job.id }
          })
          return { status: 201, body: out }
        },
      })

      const dispatch = createV1Dispatcher({
        routes: [workRoute],
        port: "3000",
        container: h.container,
        getLocalToken: () => TEST_TOKEN,
      })

      const key = "idem-par-00000000002"
      const reqs = Array.from({ length: 10 }, () =>
        dispatch(
          new Request("http://127.0.0.1:3000/v1/_test/work", {
            method: "POST",
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
              "content-type": "application/json",
              "idempotency-key": key,
            },
            body: JSON.stringify({ label: "same" }),
          }),
        ),
      )
      const responses = await Promise.all(reqs)
      expect(executions).toBe(1)
      expect(responses.filter((r) => r.status === 201)).toHaveLength(1)
      for (const r of responses) {
        expect([201, 409]).toContain(r.status)
      }

      // Same key, different body -> 422
      const mismatch = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/work", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ label: "different" }),
        }),
      )
      expect(mismatch.status).toBe(422)
      const mismatchBody = (await mismatch.json()) as { code: string }
      expect(mismatchBody.code).toBe("idempotency_key_reuse")
    } finally {
      await h.cleanup()
    }
  })

  it("AC-47: a duplicate while the first runs is 409 idempotency_in_progress; a 5xx or throw is not stored; a stale running row is taken over", async () => {
    const h = await createTestHarness()
    try {
      let releaseFirst!: () => void
      const firstPaused = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let enteredFirst!: () => void
      const firstEntered = new Promise<void>((resolve) => {
        enteredFirst = resolve
      })
      let callCount = 0
      let failMode: "none" | "throw" | "503" = "none"

      const slowRoute = route({
        method: "POST",
        path: "/v1/_test/slow",
        operationId: "testSlow",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.slow",
        idempotency: "required",
        body: z.object({ mode: z.string() }),
        response: z.object({ jobId: z.string(), attempt: z.number() }),
        handler: async ({ body, tx }) => {
          const attempt = ++callCount
          if (body.mode === "pause-first" && attempt === 1) {
            enteredFirst()
            await firstPaused
          }
          if (failMode === "throw") {
            throw new Error("boom before commit")
          }
          const out = await tx(async (catalogTx, scope) => {
            const enq = await catalogTx.jobs.enqueue({
              type: "test.slow",
              idempotencyKey: `slow:${body.mode}:${String(attempt)}`,
              payloadJson: "{}",
            })
            await catalogTx.audit.append(scope, {
              action: "test.slow",
              targetType: "job",
              targetId: enq.job.id,
              detailsJson: JSON.stringify({ jobId: enq.job.id }),
            })
            return { jobId: enq.job.id, attempt }
          })
          return { status: 201, body: out }
        },
      })

      const singleUnitRoute = route({
        method: "POST",
        path: "/v1/_test/single-unit",
        operationId: "testSingleUnit",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.single",
        idempotency: "required",
        singleUnit: true,
        body: z.object({ ok: z.boolean() }),
        response: z.object({ ok: z.boolean() }),
        handler: async ({ tx }) => {
          const out = await tx(async (catalogTx, scope) => {
            if (failMode === "503") {
              throw new CatalogBusyError(5000)
            }
            await catalogTx.audit.append(scope, {
              action: "test.single",
              detailsJson: "{}",
            })
            return { ok: true }
          })
          return { status: 200, body: out }
        },
      })

      const dispatch = createV1Dispatcher({
        routes: [slowRoute, singleUnitRoute],
        port: "3000",
        container: h.container,
        getLocalToken: () => TEST_TOKEN,
      })

      const baseHeaders = {
        host: "127.0.0.1:3000",
        authorization: `Bearer ${TEST_TOKEN}`,
        "content-type": "application/json",
      }

      // 1) Throw -> not stored, retry succeeds
      failMode = "throw"
      const failKey = "idem-fail-0000000003"
      const rFail = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/slow", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": failKey },
          body: JSON.stringify({ mode: "throw" }),
        }),
      )
      expect(rFail.status).toBe(500)
      failMode = "none"
      const rRetry = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/slow", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": failKey },
          body: JSON.stringify({ mode: "throw" }),
        }),
      )
      expect(rRetry.status).toBe(201)

      // 2) Single-unit route failing 503 leaves no row; retry is not 409
      failMode = "503"
      const singleKey = "idem-sngl-0000000004"
      const r503 = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/single-unit", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": singleKey },
          body: JSON.stringify({ ok: true }),
        }),
      )
      expect(r503.status).toBe(503)
      failMode = "none"
      const rSingleRetry = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/single-unit", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": singleKey },
          body: JSON.stringify({ ok: true }),
        }),
      )
      expect(rSingleRetry.status).toBe(200)

      // 3) Duplicate while running -> 409; after TAKEOVER_AGE_MS, 10 parallel duplicates take over once;
      //    late first owner's commit rolls back so only 1 effect commits!
      callCount = 0
      const takeoverKey = "idem-take-0000000005"
      const firstPromise = dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/slow", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": takeoverKey },
          body: JSON.stringify({ mode: "pause-first" }),
        }),
      )
      await firstEntered

      const inProgress = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/slow", {
          method: "POST",
          headers: { ...baseHeaders, "idempotency-key": takeoverKey },
          body: JSON.stringify({ mode: "pause-first" }),
        }),
      )
      expect(inProgress.status).toBe(409)
      expect(inProgress.headers.get("retry-after")).toBe("1")
      expect(((await inProgress.json()) as { code: string }).code).toBe("idempotency_in_progress")

      // Advance clock past TAKEOVER_AGE_MS
      h.advanceMs(TAKEOVER_AGE_MS + 1_000)

      const takeoverResponses = await Promise.all(
        Array.from({ length: 10 }, () =>
          dispatch(
            new Request("http://127.0.0.1:3000/v1/_test/slow", {
              method: "POST",
              headers: { ...baseHeaders, "idempotency-key": takeoverKey },
              body: JSON.stringify({ mode: "pause-first" }),
            }),
          ),
        ),
      )
      expect(callCount).toBe(2)
      expect(takeoverResponses.filter((r) => r.status === 201)).toHaveLength(1)

      // Now let the stale first owner finish -> its tx.idempotency.done fence must roll back!
      releaseFirst()
      await firstPromise

      const slowJobs = h.store.writer.readOnly(
        (db) =>
          (
            db
              .prepare("select count(*) as c from job where idempotency_key like 'slow:pause-first:%'")
              .get() as { c: number }
          ).c,
      )
      expect(slowJobs).toBe(1)
    } finally {
      await h.cleanup()
    }
  })

  it("AC-47: a required-key route without a key is 400; keys expire after 24 h", async () => {
    const h = await createTestHarness()
    try {
      let count = 0
      const reqKeyRoute = route({
        method: "POST",
        path: "/v1/_test/reqkey",
        operationId: "testReqKey",
        permission: "job:write",
        scope: "write",
        rateClass: "write",
        audit: "test.reqkey",
        idempotency: "required",
        body: z.object({ v: z.number() }),
        response: z.object({ n: z.number() }),
        handler: async ({ tx }) => {
          const n = ++count
          const out = await tx(async (catalogTx, scope) => {
            await catalogTx.audit.append(scope, { action: "test.reqkey", detailsJson: "{}" })
            return { n }
          })
          return { status: 200, body: out }
        },
      })

      const dispatch = createV1Dispatcher({
        routes: [reqKeyRoute],
        port: "3000",
        container: h.container,
        getLocalToken: () => TEST_TOKEN,
      })

      const missing = await dispatch(
        new Request("http://127.0.0.1:3000/v1/_test/reqkey", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ v: 1 }),
        }),
      )
      expect(missing.status).toBe(400)
      expect(((await missing.json()) as { code: string }).code).toBe("idempotency_key_required")

      const key = "idem-exp-00000000006"
      const makeReq = () =>
        new Request("http://127.0.0.1:3000/v1/_test/reqkey", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ v: 1 }),
        })

      const r1 = await dispatch(makeReq())
      expect(await r1.json()).toEqual({ n: 1 })

      // Still valid at 23h 59m
      h.advanceMs(24 * 60 * 60 * 1_000 - 60_000)
      const r2 = await dispatch(makeReq())
      expect(r2.headers.get("idempotent-replayed")).toBe("true")
      expect(await r2.json()).toEqual({ n: 1 })

      // Expired after 24h
      h.advanceMs(120_000)
      const r3 = await dispatch(makeReq())
      expect(r3.headers.get("idempotent-replayed")).toBeNull()
      expect(await r3.json()).toEqual({ n: 2 })
    } finally {
      await h.cleanup()
    }
  })

  it("AC-47: a keyed POST on a readOnly route writes no idempotency row and is not replayed", async () => {
    const h = await createTestHarness()
    try {
      let executions = 0
      const searchRoute = route({
        method: "POST",
        path: "/v1/search",
        operationId: "testReadOnlySearch",
        permission: "search",
        scope: "read",
        rateClass: "read",
        readOnly: true,
        body: z.object({ q: z.string() }),
        response: z.object({ count: z.number() }),
        handler: () => {
          executions += 1
          return Promise.resolve({ body: { count: executions } })
        },
      })

      const dispatch = createV1Dispatcher({
        routes: [searchRoute],
        port: "3000",
        container: h.container,
        getLocalToken: () => TEST_TOKEN,
      })

      const key = "idem-ro-000000000007"
      const makeReq = () =>
        new Request("http://127.0.0.1:3000/v1/search", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            authorization: `Bearer ${TEST_TOKEN}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({ q: "gdp" }),
        })

      const r1 = await dispatch(makeReq())
      expect(r1.status).toBe(200)
      expect(r1.headers.get("idempotent-replayed")).toBeNull()
      expect(await r1.json()).toEqual({ count: 1 })

      const r2 = await dispatch(makeReq())
      expect(r2.status).toBe(200)
      expect(r2.headers.get("idempotent-replayed")).toBeNull()
      expect(await r2.json()).toEqual({ count: 2 })

      const rowCount = h.store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from idempotency_key").get() as { c: number }).c,
      )
      expect(rowCount).toBe(0)
    } finally {
      await h.cleanup()
    }
  })
})
