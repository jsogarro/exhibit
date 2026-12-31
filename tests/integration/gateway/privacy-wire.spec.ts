import http from "node:http"
import net, { type AddressInfo } from "node:net"

import { describe, expect, it, vi } from "vitest"

import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createGateway } from "../../../core/application/ai/gateway"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { GatewayError } from "../../../core/application/ports/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import { loadConfig } from "../../../core/config/load"
import type { PrivacyLevel } from "../../../core/domain/ai/privacy"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import type { StageMap } from "../../../core/domain/ai/stage-map"
import { TASKS } from "../../../core/domain/ai/tasks"

function stageForTask(t: string) {
  if (t.startsWith("extract.")) return { stage: "extraction" as const }
  if (t.startsWith("answer.")) return { stage: "answer" as const }
  if (t.startsWith("dashboard.") || t === "report.compose") return { stage: "compose" as const }
  return { stage: "exempt" as const, reason: "exempt" }
}

const STAGE_MAP: StageMap = Object.fromEntries(TASKS.map((t) => [t, stageForTask(t)])) as StageMap

const CATALOG = {
  date: "2026-12-24",
  models: [
    { id: "m/primary", providers: ["Google"], capabilities: ["vision", "json_schema"] as const, contextLength: 100_000, zdr: true },
    { id: "m/fallback", providers: ["Google"], capabilities: ["vision", "json_schema"] as const, contextLength: 100_000, zdr: true },
    { id: "local/primary", providers: ["local"], capabilities: ["vision", "json_schema"] as const, contextLength: 100_000, zdr: true, local: true },
  ],
}

const PRICES = {
  date: "2026-12-24",
  models: {
    "m/primary": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "m/fallback": { inputPerMTokUsd: 0.3, outputPerMTokUsd: 1.0 },
    "local/primary": { inputPerMTokUsd: 0, outputPerMTokUsd: 0 },
  },
}

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

describe("privacy wire flags and local_only loopback guard", () => {
  it("AC-60: the raw request at the stub carries exactly the privacy flags of the level, on every fallback hop, with CS_MODEL_BASE_URL overridden too", async () => {
    const capturedBodies: Record<string, unknown>[] = []
    let failFirstForHopTest = false

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
        capturedBodies.push(parsed)
        if (failFirstForHopTest) {
          failFirstForHopTest = false
          res.writeHead(502, { "Content-Type": "application/json" })
          res.end(JSON.stringify({ error: { message: "bad gateway" } }))
          return
        }
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: "gen-wire-1",
            model: parsed.model,
            provider: "Google",
            choices: [{ message: { role: "assistant", content: JSON.stringify({ ok: true }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as AddressInfo).port
    const overrideUrl = `http://127.0.0.1:${String(port)}/v1`

    try {
      const { config } = loadConfig({ CS_MODEL_BASE_URL: overrideUrl })
      expect(config.CS_MODEL_BASE_URL).toBe(overrideUrl)

      const table = validateRuleTable({
        rawTable: {
          schemaVersion: "cs.routes/1",
          date: "2026-12-24",
          rules: [
            {
              id: "local-row",
              task: "extract.page.detect",
              when: { capabilities: ["vision"], privacyAtLeast: "local_only" },
              model: "local/primary",
              fallbacks: [],
              provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
              params: { temperature: 0, maxOutputTokens: 1024 },
              costCeilingUsd: 0,
              validated: false,
            },
            {
              id: "cloud-row",
              task: "extract.page.detect",
              when: { capabilities: ["vision"] },
              model: "m/primary",
              fallbacks: ["m/fallback"],
              provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
              params: { temperature: 0, maxOutputTokens: 1024 },
              costCeilingUsd: 0.05,
              validated: false,
            },
          ],
        },
        catalog: CATALOG,
        prices: PRICES,
        stageMap: STAGE_MAP,
        runSummaries: {},
        hasher: nodeHasher,
        mode: "runtime",
      })

      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z"), sleep: () => Promise.resolve() }
      const idGen = createNodeIdGen(clock)
      const store = createMemoryUsageStore()
      const meter = createUsageMeter({ store, clock, idGen })
      const transport = createOpenRouterTransport({
        baseUrl: config.CS_MODEL_BASE_URL,
        apiKey: "test-key",
        retryAttempts: 1,
      })
      const gateway = createGateway({ table, transport, meter, hasher: nodeHasher, clock, idGen })

      const cases: readonly {
        readonly level: PrivacyLevel
        readonly expectedProvider: Record<string, unknown>
        readonly testFallback: boolean
      }[] = [
        {
          level: "any",
          expectedProvider: { order: ["Google"], data_collection: "allow", zdr: false, allow_fallbacks: false },
          testFallback: true,
        },
        {
          level: "no_train",
          expectedProvider: { order: ["Google"], data_collection: "deny", zdr: false, allow_fallbacks: false },
          testFallback: true,
        },
        {
          level: "zdr",
          expectedProvider: { order: ["Google"], data_collection: "deny", zdr: true, allow_fallbacks: false },
          testFallback: true,
        },
        {
          level: "local_only",
          expectedProvider: { order: ["local"], data_collection: "deny", zdr: false, allow_fallbacks: false },
          testFallback: false,
        },
      ]

      for (const tc of cases) {
        capturedBodies.length = 0
        failFirstForHopTest = tc.testFallback
        const rsv = await meter.reserve(PRINCIPAL, null, "extract.page.detect", 50_000)
        if (!rsv.ok) throw new Error("expected reservation")
        await gateway.call(
          {
            workspaceId: PRINCIPAL.workspaceId,
            task: "extract.page.detect",
            inputs: { imageCount: 1 },
            constraints: { privacy: tc.level, maxCostUsd: 0.05 },
            jobId: null,
          },
          { kind: "chat", messages: [{ role: "user", content: "ping" }] },
          (raw) => raw,
          { signal: new AbortController().signal, reservation: rsv.reservation, source: "job", requestId: `req-${tc.level}` },
        )

        if (tc.testFallback) {
          expect(capturedBodies).toHaveLength(2)
          expect(capturedBodies[0].provider).toEqual(tc.expectedProvider)
          // Hop 2 MUST carry identical privacy flags as Hop 1 (F41)
          expect(capturedBodies[1].provider).toEqual(capturedBodies[0].provider)
          expect(capturedBodies[0].model).toBe("m/primary")
          expect(capturedBodies[1].model).toBe("m/fallback")
        } else {
          expect(capturedBodies).toHaveLength(1)
          expect(capturedBodies[0].provider).toEqual(tc.expectedProvider)
          expect(capturedBodies[0].model).toBe("local/primary")
        }
      }
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })

  it("AC-60: local_only with a non-loopback base URL throws before a socket opens", async () => {
    const connectSpy = vi.spyOn(net.Socket.prototype, "connect")
    try {
      const table = validateRuleTable({
        rawTable: {
          schemaVersion: "cs.routes/1",
          date: "2026-12-24",
          rules: [
            {
              id: "local-row",
              task: "extract.page.detect",
              when: { capabilities: ["vision"], privacyAtLeast: "local_only" },
              model: "local/primary",
              fallbacks: [],
              provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
              params: { temperature: 0, maxOutputTokens: 1024 },
              costCeilingUsd: 0,
              validated: false,
            },
          ],
        },
        catalog: CATALOG,
        prices: PRICES,
        stageMap: STAGE_MAP,
        runSummaries: {},
        hasher: nodeHasher,
        mode: "runtime",
      })
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createNodeIdGen(clock)
      const store = createMemoryUsageStore()
      const meter = createUsageMeter({ store, clock, idGen })
      const transport = createOpenRouterTransport({ baseUrl: "https://openrouter.ai/api/v1" })
      const gateway = createGateway({ table, transport, meter, hasher: nodeHasher, clock, idGen })
      const rsv = await meter.reserve(PRINCIPAL, null, "extract.page.detect", 0)
      if (!rsv.ok) throw new Error("expected reservation")

      let caught: unknown
      try {
        await gateway.call(
          {
            workspaceId: PRINCIPAL.workspaceId,
            task: "extract.page.detect",
            inputs: { imageCount: 1 },
            constraints: { privacy: "local_only", maxCostUsd: 0 },
            jobId: null,
          },
          { kind: "chat", messages: [{ role: "user", content: "hi" }] },
          (raw) => raw,
          { signal: new AbortController().signal, reservation: rsv.reservation, source: "web", requestId: "req-nonloop" },
        )
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(GatewayError)
      expect((caught as GatewayError).code).toBe("policy")
      expect(connectSpy).not.toHaveBeenCalled()
    } finally {
      connectSpy.mockRestore()
    }
  })
})
