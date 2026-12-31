import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createGateway, WEB_GATEWAY_DEADLINE_MS } from "../../../core/application/ai/gateway"
import { TAKEOVER_AGE_MS } from "../../../core/application/local/idempotency"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { GatewayError } from "../../../core/application/ports/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import {
  CS_DB_BUSY_TIMEOUT_DEFAULT_MS,
  CS_DB_BUSY_TIMEOUT_MAX_MS,
} from "../../../core/config/schema"
import type { RouteRequest } from "../../../core/domain/ai/route"

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

describe("idempotency takeover age vs web gateway deadline", () => {
  it("AC-47: the idempotency takeover age exceeds the longest synchronous handler bound", async () => {
    // At defaults and maxima: TAKEOVER_AGE_MS > WEB_GATEWAY_DEADLINE_MS + CS_DB_BUSY_TIMEOUT_MS
    expect(TAKEOVER_AGE_MS).toBeGreaterThan(WEB_GATEWAY_DEADLINE_MS + CS_DB_BUSY_TIMEOUT_DEFAULT_MS)
    expect(TAKEOVER_AGE_MS).toBeGreaterThan(WEB_GATEWAY_DEADLINE_MS + CS_DB_BUSY_TIMEOUT_MAX_MS)

    // WEB_GATEWAY_DEADLINE_MS bounds a web-role gateway operation as a whole
    // (every retry, backoff and ordered fallback included) on the injected clock.
    const startMs = Date.parse("2026-12-24T12:00:00.000Z")
    let nowMs = startMs
    const fakeClock = {
      now: () => new Date(nowMs),
      sleep: (ms: number) => {
        nowMs += ms
        return Promise.resolve()
      },
    }
    const idGen = createNodeIdGen(fakeClock)
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    const store = createMemoryUsageStore()
    const meter = createUsageMeter({ store, clock: fakeClock, idGen })

    // Scripted fake fails every attempt with 429 Retry-After: 25s (each attempt takes 5s)
    const transport = createFakeGatewayTransport(() => {
      nowMs += 5_000
      return {
        kind: "error",
        status: 429,
        retryAfter: "25",
        message: "rate limited",
        fallbackReason: "rate_limit",
      }
    })

    const gateway = createGateway({
      table,
      transport,
      meter,
      hasher: nodeHasher,
      clock: fakeClock,
      idGen,
      role: "web",
    })

    const req: RouteRequest = {
      workspaceId: PRINCIPAL.workspaceId,
      task: "extract.page.detect",
      inputs: { imageCount: 1 },
      constraints: { privacy: "no_train", maxCostUsd: 0.05 },
      jobId: null,
    }
    const rsv = await meter.reserve(PRINCIPAL, null, req.task, 20_000)
    if (!rsv.ok) throw new Error("expected reservation")

    let caught: unknown
    try {
      await gateway.call(
        req,
        { kind: "chat", messages: [{ role: "user", content: "hi" }] },
        (raw) => raw,
        { signal: new AbortController().signal, reservation: rsv.reservation, source: "web", requestId: "req-web-dl" },
      )
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(GatewayError)
    expect((caught as GatewayError).code).toBe("gateway_timeout")
    expect(nowMs - startMs).toBeGreaterThanOrEqual(WEB_GATEWAY_DEADLINE_MS)
    expect(nowMs - startMs).toBeLessThanOrEqual(WEB_GATEWAY_DEADLINE_MS + 5_000)
  })
})
