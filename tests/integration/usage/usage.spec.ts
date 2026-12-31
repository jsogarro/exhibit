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

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const TEST_TOKEN = "a".repeat(64)
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("integration/usage", () => {
  it("AC-57@M5: /v1/usage groups spend by source", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-usage-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store })

    try {
      const ws1 = prepared.defaultWorkspaceId
      const ws2 = await store.createWorkspace({ slug: "ws2", name: "WS2", ownerId: prepared.localUserId })
      const now = clock.now().toISOString()

      await store.writer.write((db) => {
        const ins = db.prepare(
          `insert into usage_ledger (
            workspace_id, id, user_id, request_id, task, source, rule_table_version, rule_id,
            model_requested, cache_hit, cost_micros, cost_source, status, created_at
          ) values (?, ?, ?, 'req', 'ask_synthesis', ?, 'v1', 'r1', 'm', 0, ?, 'provider', 'ok', ?)`,
        )
        ins.run(ws1, idGen.next("ldg"), prepared.localUserId, "web", 15_000, now)
        ins.run(ws1, idGen.next("ldg"), prepared.localUserId, "web", 5_000, now)
        ins.run(ws1, idGen.next("ldg"), prepared.localUserId, "api", 30_000, now)
        ins.run(ws1, idGen.next("ldg"), prepared.localUserId, "mcp", 12_000, now)
        ins.run(ws1, idGen.next("ldg"), prepared.localUserId, "job", 40_000, now)
        // Other workspace spend must not appear
        ins.run(ws2, idGen.next("ldg"), prepared.localUserId, "web", 999_000, now)
      })

      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const res = await dispatch(
        new Request("http://127.0.0.1:3000/v1/usage", {
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` },
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        totalCostMicros: number
        bySource: { source: string; costMicros: number; calls: number }[]
      }
      expect(body.totalCostMicros).toBe(102_000)
      const byMap = new Map(body.bySource.map((r) => [r.source, r]))
      expect(byMap.get("web")).toEqual({ source: "web", costMicros: 20_000, calls: 2 })
      expect(byMap.get("api")).toEqual({ source: "api", costMicros: 30_000, calls: 1 })
      expect(byMap.get("mcp")).toEqual({ source: "mcp", costMicros: 12_000, calls: 1 })
      expect(byMap.get("job")).toEqual({ source: "job", costMicros: 40_000, calls: 1 })
    } finally {
      await container.close()
      store.close()
    }
  })

  it("api: GET and PUT /v1/usage/limits read and set caps by scope, PUT needs If-Match and is audited", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-usage-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const config = loadConfig({ CS_DATA_ROOT: dir }).config
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const container = compose(config, { clock, idGen, catalog: store })

    try {
      const wsId = prepared.defaultWorkspaceId
      const dispatch = createV1Dispatcher({
        routes: V1_ROUTES,
        port: "3000",
        container,
        getLocalToken: () => TEST_TOKEN,
      })
      const hdrs = { host: "127.0.0.1:3000", authorization: `Bearer ${TEST_TOKEN}` }

      const get1 = await dispatch(new Request("http://127.0.0.1:3000/v1/usage/limits", { headers: hdrs }))
      expect(get1.status).toBe(200)
      const etag1 = get1.headers.get("etag")
      expect(etag1).toBeTruthy()
      const body1 = (await get1.json()) as { data: unknown[] }
      expect(body1.data).toEqual([])

      const payload = {
        limits: [
          { scope: "workspace", scopeId: wsId, period: "day", limitMicros: 500_000, mode: "block" },
          { scope: "user", scopeId: prepared.localUserId, period: "month", limitMicros: 2_000_000, mode: "warn" },
        ],
      }

      // Missing If-Match -> 428
      const noIfMatch = await dispatch(
        new Request("http://127.0.0.1:3000/v1/usage/limits", {
          method: "PUT",
          headers: { ...hdrs, "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
      expect(noIfMatch.status).toBe(428)

      // Stale If-Match -> 412
      const stale = await dispatch(
        new Request("http://127.0.0.1:3000/v1/usage/limits", {
          method: "PUT",
          headers: { ...hdrs, "content-type": "application/json", "if-match": '"stale"' },
          body: JSON.stringify(payload),
        }),
      )
      expect(stale.status).toBe(412)

      // Matching If-Match -> 200 + new ETag + audit row
      const okPut = await dispatch(
        new Request("http://127.0.0.1:3000/v1/usage/limits", {
          method: "PUT",
          headers: { ...hdrs, "content-type": "application/json", "if-match": must(etag1) },
          body: JSON.stringify(payload),
        }),
      )
      expect(okPut.status).toBe(200)
      const etag2 = okPut.headers.get("etag")
      expect(etag2).toBeTruthy()
      expect(etag2).not.toBe(etag1)

      const get2 = await dispatch(new Request("http://127.0.0.1:3000/v1/usage/limits", { headers: hdrs }))
      expect(get2.status).toBe(200)
      const body2 = (await get2.json()) as { data: { scope: string; scopeId: string; period: string; limitMicros: number; mode: string }[] }
      expect(body2.data).toHaveLength(2)

      const audits = store.writer.readOnly(
        (db) => db.prepare("select action from audit_event where action = 'usage_limits.update'").all() as { action: string }[],
      )
      expect(audits).toHaveLength(1)
    } finally {
      await container.close()
      store.close()
    }
  })
})
