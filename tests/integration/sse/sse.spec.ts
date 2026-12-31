import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import { createJobSseResponse, DEFAULT_SSE_KEEPALIVE_MS } from "../../../http/sse"

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("integration/sse", () => {
  it("AC-54: keepalive within 20 s; stream ends after the terminal event; another workspace's job is 404; the sixth concurrent stream is 429", async () => {
    expect(DEFAULT_SSE_KEEPALIVE_MS).toBeLessThanOrEqual(20_000)

    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-sse-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store })

    try {
      const ws1 = prepared.defaultWorkspaceId
      const ws2 = await store.createWorkspace({ slug: "other", name: "Other", ownerId: prepared.localUserId })
      const jobWs1 = idGen.next("job")
      const jobWs2 = idGen.next("job")
      const now = clock.now().toISOString()

      await store.writer.write((db) => {
        db.prepare(
          "insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.preflight', 'leased', ?, 'sse-1', '{}', ?, ?)",
        ).run(ws1, jobWs1, now, now, now)
        db.prepare(
          "insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.preflight', 'leased', ?, 'sse-2', '{}', ?, ?)",
        ).run(ws2, jobWs2, now, now, now)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      // 1. Another workspace's job is 404
      const otherWsRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/jobs/${jobWs2}/events`, { headers: hdrs }),
      )
      expect(otherWsRes.status).toBe(404)

      // 2. Keepalive arrives promptly and stream ends after terminal event
      const acKeep = new AbortController()
      const principal = await container.localPrincipal.getLocalPrincipal()
      const directRes = createJobSseResponse({
        request: new Request(`http://127.0.0.1:3000/v1/jobs/${jobWs1}/events`, { signal: acKeep.signal }),
        sseHub: container.sseHub,
        keepaliveMs: 30,
        pollIntervalMs: 25,
        loadJob: () => container.services.jobs.get(principal, jobWs1),
        loadEvents: (afterSeq) => container.services.jobs.events(principal, jobWs1, afterSeq),
      })
      if (!directRes.body) throw new Error("expected SSE body")
      const reader = directRes.body.getReader()
      const dec = new TextDecoder()
      const firstChunk = await reader.read()
      expect(firstChunk.done).toBe(false)
      expect(dec.decode(firstChunk.value)).toContain(": keepalive")

      // Emit a terminal event and mark job succeeded -> stream must end cleanly
      await store.writer.write((db) => {
        db.prepare(
          "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'job.succeeded', '{\"done\":true}')",
        ).run(ws1, jobWs1, now)
        db.prepare("update job set state = 'succeeded', finished_at = ? where workspace_id = ? and id = ?").run(
          now,
          ws1,
          jobWs1,
        )
      })

      let rest = ""
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        rest += dec.decode(next.value, { stream: true })
      }
      expect(rest).toContain("event: job.succeeded")
      expect(rest).toContain('{"done":true}')

      // 3. Re-open a live job and verify 5 concurrent streams succeed, 6th is 429 rate_limited
      const liveJob = idGen.next("job")
      await store.writer.write((db) => {
        db.prepare(
          "insert into job (workspace_id, id, type, state, run_after, idempotency_key, payload_json, created_at, updated_at) values (?, ?, 'ingest.preflight', 'leased', ?, 'sse-live', '{}', ?, ?)",
        ).run(ws1, liveJob, now, now, now)
      })

      const ctrls: AbortController[] = []
      const responses: Response[] = []
      try {
        for (let i = 0; i < 5; i += 1) {
          const ac = new AbortController()
          ctrls.push(ac)
          const res = await dispatch(
            new Request(`http://127.0.0.1:3000/v1/jobs/${liveJob}/events`, {
              headers: hdrs,
              signal: ac.signal,
            }),
          )
          expect(res.status).toBe(200)
          responses.push(res)
        }

        const sixth = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${liveJob}/events`, { headers: hdrs }),
        )
        expect(sixth.status).toBe(429)
        const body = (await sixth.json()) as { code: string }
        expect(body.code).toBe("rate_limited")
        expect(sixth.headers.get("retry-after")).toBeTruthy()

        // Closing one stream frees a slot for a new stream
        ctrls[0].abort()
        await responses[0].body?.cancel().catch(() => { /* ignore cancel error */ })
        await new Promise((r) => setTimeout(r, 20))

        const seventhAc = new AbortController()
        ctrls.push(seventhAc)
        const seventh = await dispatch(
          new Request(`http://127.0.0.1:3000/v1/jobs/${liveJob}/events`, {
            headers: hdrs,
            signal: seventhAc.signal,
          }),
        )
        expect(seventh.status).toBe(200)
        responses.push(seventh)
      } finally {
        for (const ac of ctrls) ac.abort()
        for (const r of responses) await r.body?.cancel().catch(() => { /* ignore cancel error */ })
      }
    } finally {
      await container.close()
      store.close()
    }
  })
})
