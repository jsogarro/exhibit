import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createSqliteUsageStore } from "../../../core/adapters/gateway-openrouter/usage-sqlite"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createGateway } from "../../../core/application/ai/gateway"
import type { Principal } from "../../../core/application/local/principal"
import type { GatewayTransport } from "../../../core/application/ports/gateway"
import { BudgetExhaustedError } from "../../../core/application/usage/caps"
import { createUsageMeter } from "../../../core/application/usage/meter"
import { resolveRuntimeRuleTable } from "../../../core/adapters/rule-table-fs/load"
import { nodeHasher } from "../../../core/adapters/hash"
import { problemResponse } from "../../../http/problems"

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

function makeFakeTransport(costUsd: number, delayMs = 0): GatewayTransport {
  return {
    send: async () => {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
      return {
        payload: { choices: [{ message: { content: '{"ok":true}' } }] },
        actualModel: "openai/gpt-4.1-mini",
        actualProvider: "openai",
        inputTokens: 100,
        outputTokens: 50,
        providerCostUsd: costUsd,
        latencyMs: 12,
      }
    },
  }
}

describe("usage/caps", () => {
  it("AC-56: with no usage_limit rows nothing is capped and every call writes the ledger", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-caps-1-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const usageStore = createSqliteUsageStore(store.writer)
    const meter = createUsageMeter({ store: usageStore, clock, idGen })
    const table = resolveRuntimeRuleTable({ hasher: nodeHasher })
    const gateway = createGateway({
      table,
      transport: makeFakeTransport(0.25),
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "web",
    })

    try {
      const principal: Principal = {
        kind: "user",
        userId: prepared.localUserId,
        workspaceId: prepared.defaultWorkspaceId,
        role: "owner",
        via: "local",
      }
      for (let i = 0; i < 4; i += 1) {
        const res = await meter.reserve(principal, null, "extract.page.detect", 250_000)
        expect(res).toMatchObject({ ok: true })
        if (!res.ok) continue
        await gateway.call(
          { workspaceId: prepared.defaultWorkspaceId, task: "extract.page.detect", inputs: {}, constraints: { privacy: "any", maxCostUsd: 1 }, jobId: null },
          { kind: "chat", messages: [{ role: "user", content: `q-${String(i)}` }] },
          (raw) => raw,
          { signal: new AbortController().signal, reservation: res.reservation, source: "web", requestId: `r-${String(i)}` },
        )
      }

      const ledgerCount = store.writer.readOnly(
        (db) => (db.prepare("select count(*) as c from usage_ledger").get() as { c: number }).c,
      )
      expect(ledgerCount).toBe(4)
    } finally {
      store.close()
    }
  })

  it("AC-56: with a $0.10 cap and $0.04 estimates, five concurrent calls under one principal admit at most two and reject the rest 429 budget_exhausted", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-caps-2-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const usageStore = createSqliteUsageStore(store.writer)
    const meter = createUsageMeter({ store: usageStore, clock, idGen })
    const table = resolveRuntimeRuleTable({ hasher: nodeHasher })
    const gateway = createGateway({
      table,
      transport: makeFakeTransport(0.04, 20),
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "web",
    })

    try {
      const wsId = prepared.defaultWorkspaceId
      const key1 = idGen.next("key")
      const key2 = idGen.next("key")
      await store.writer.write((db) => {
        // $0.10 day cap on api_key key1 (100_000 micros)
        db.prepare(
          "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'api_key', ?, 'day', 100000, 'block')",
        ).run(wsId, key1)
        // Separate $0.10 day cap on api_key key2 belonging to the SAME user
        db.prepare(
          "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'api_key', ?, 'day', 100000, 'block')",
        ).run(wsId, key2)
      })

      const principal1: Principal = {
        kind: "apiKey",
        keyId: key1,
        userId: prepared.localUserId,
        workspaceId: wsId,
        role: "owner",
        scopes: new Set(["read", "write", "ask"]),
      }
      const principal2: Principal = {
        kind: "apiKey",
        keyId: key2,
        userId: prepared.localUserId,
        workspaceId: wsId,
        role: "owner",
        scopes: new Set(["read", "write", "ask"]),
      }

      // Five concurrent calls under principal1 with $0.04 estimates (40_000 micros)
      const results = await Promise.all(
        Array.from({ length: 5 }, async (_, i) => {
          const rsv = await meter.reserve(principal1, null, "extract.page.detect", 40_000)
          if (!rsv.ok) {
            return { admitted: false as const, err: new BudgetExhaustedError(rsv) }
          }
          await gateway.call(
            { workspaceId: prepared.defaultWorkspaceId, task: "extract.page.detect", inputs: {}, constraints: { privacy: "any", maxCostUsd: 1 }, jobId: null },
            { kind: "chat", messages: [{ role: "user", content: `c-${String(i)}` }] },
            (raw) => raw,
            { signal: new AbortController().signal, reservation: rsv.reservation, source: "api", requestId: `rc-${String(i)}` },
          )
          return { admitted: true as const }
        }),
      )

      const admitted = results.filter((r) => r.admitted)
      const rejected = results.filter((r) => !r.admitted)
      expect(admitted.length).toBe(2)
      expect(rejected.length).toBe(3)

      for (const r of rejected) {
        const resp = problemResponse(r.err, "req_cap")
        expect(resp.status).toBe(429)
        expect(resp.headers.get("retry-after")).toBeTruthy()
        const body = (await resp.json()) as { code: string }
        expect(body.code).toBe("budget_exhausted")
      }

      // Per-principal isolation: principal2 (different api_key, same user) must NOT be blocked by principal1's spend
      const otherKeyReserve = await meter.reserve(principal2, null, "extract.page.detect", 40_000)
      expect(otherKeyReserve.ok).toBe(true)
    } finally {
      store.close()
    }
  })

  it("AC-56: settled sums equal the fake gateway's costs; failed or canceled calls release; stale reservations are reaped; caps reset at UTC boundaries; warn never blocks", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-caps-3-"))
    dirs.push(dir)
    let nowMs = Date.parse("2026-12-31T23:59:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen })
    const usageStore = createSqliteUsageStore(store.writer)
    const meter = createUsageMeter({ store: usageStore, clock, idGen, reservationTtlMs: 60_000 })
    const table = resolveRuntimeRuleTable({ hasher: nodeHasher })
    const gateway = createGateway({
      table,
      transport: makeFakeTransport(0.03),
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "web",
    })

    try {
      const wsId = prepared.defaultWorkspaceId
      const principal: Principal = {
        kind: "user",
        userId: prepared.localUserId,
        workspaceId: wsId,
        role: "owner",
        via: "local",
      }

      await store.writer.write((db) => {
        db.prepare(
          "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'user', ?, 'day', 70000, 'block')",
        ).run(wsId, prepared.localUserId)
        db.prepare(
          "insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode) values (?, 'workspace', ?, 'month', 100000, 'block')",
        ).run(wsId, wsId)
      })

      // 1. Settle two calls ($0.03 each = 60_000 micros)
      for (let i = 0; i < 2; i += 1) {
        const r = await meter.reserve(principal, null, "extract.page.detect", 30_000)
        expect(r.ok).toBe(true)
        if (r.ok) {
          await gateway.call(
            { workspaceId: prepared.defaultWorkspaceId, task: "extract.page.detect", inputs: {}, constraints: { privacy: "any", maxCostUsd: 1 }, jobId: null },
            { kind: "chat", messages: [{ role: "user", content: `s-${String(i)}` }] },
            (raw) => raw,
            { signal: new AbortController().signal, reservation: r.reservation, source: "web", requestId: `rs-${String(i)}` },
          )
        }
      }
      const sum1 = store.writer.readOnly(
        (db) => (db.prepare("select coalesce(sum(cost_micros), 0) as s from usage_ledger").get() as { s: number }).s,
      )
      expect(sum1).toBe(60_000)

      // 2. Failed/canceled call releases its reservation
      const rFail = await meter.reserve(principal, null, "extract.page.detect", 10_000)
      expect(rFail.ok).toBe(true)
      // While held, another 10_000 exceeds 70_000 day cap
      const blockedWhileHeld = await meter.reserve(principal, null, "extract.page.detect", 10_000)
      expect(blockedWhileHeld.ok).toBe(false)
      if (rFail.ok) await meter.release(rFail.reservation)
      const afterRelease = await meter.reserve(principal, null, "extract.page.detect", 10_000)
      expect(afterRelease.ok).toBe(true)

      // 3. Stale reservation is reaped after TTL
      nowMs += 61_000 // crosses 2027-01-01T00:00:01Z too — let's test reap BEFORE UTC boundary first!
      nowMs = Date.parse("2026-12-31T23:59:59.000Z")
      // Manually expire the held reservation to test reap before UTC boundary
      await store.writer.write((db) => {
        db.prepare("update usage_reservation set expires_at = ? where state = 'held'").run(
          "2026-12-31T23:59:58.000Z",
        )
      })
      const reaped = await meter.reapExpired()
      expect(reaped).toBe(1)
      const afterReap = await meter.reserve(principal, null, "extract.page.detect", 10_000)
      expect(afterReap.ok).toBe(true)
      if (afterReap.ok) await meter.release(afterReap.reservation)

      // 4. UTC day & month boundary reset (2027-01-01T00:00:00Z)
      nowMs = Date.parse("2027-01-01T00:00:00.000Z")
      const nextDayReserve = await meter.reserve(principal, null, "extract.page.detect", 70_000)
      expect(nextDayReserve.ok).toBe(true)
      if (nextDayReserve.ok) await meter.release(nextDayReserve.reservation)

      // 5. mode = 'warn' never blocks even when over cap
      await store.writer.write((db) => {
        db.prepare(
          "update usage_limit set limit_micros = 1000, mode = 'warn' where workspace_id = ?",
        ).run(wsId)
      })
      const warnReserve = await meter.reserve(principal, null, "extract.page.detect", 50_000)
      expect(warnReserve.ok).toBe(true)
      if (warnReserve.ok) {
        expect(warnReserve.warnings?.length ?? 0).toBeGreaterThanOrEqual(1)
        await meter.release(warnReserve.reservation)
      }
    } finally {
      store.close()
    }
  })
})
