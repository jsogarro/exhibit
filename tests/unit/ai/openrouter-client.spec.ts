import { describe, expect, it } from "vitest"

import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createGateway } from "../../../core/application/ai/gateway"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import { GatewayError, type FallbackReason } from "../../../core/application/ports/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import type { RouteRequest } from "../../../core/domain/ai/route"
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

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

const ROUTE_REQ: RouteRequest = {
  workspaceId: PRINCIPAL.workspaceId,
  task: "extract.page.detect",
  inputs: { imageCount: 1, approxInputTokens: 200, approxOutputTokens: 50 },
  constraints: { privacy: "no_train", maxCostUsd: 0.05 },
  jobId: null,
}

const CHAT_PAYLOAD = {
  kind: "chat" as const,
  messages: [{ role: "user" as const, content: "Detect charts" }],
}

function makeTestTable() {
  return validateRuleTable({
    rawTable: {
      schemaVersion: "cs.routes/1",
      date: "2026-12-26",
      rules: [
        {
          id: "extract-page-detect-v1",
          task: "extract.page.detect",
          when: { capabilities: ["vision", "json_schema"] },
          model: "google/gemini-2.5-flash-lite",
          fallbacks: ["google/gemini-3.1-flash-lite"],
          provider: { order: ["Google AI Studio", "Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
          params: { temperature: 0, maxOutputTokens: 1024 },
          costCeilingUsd: 0.02,
          validated: false,
        },
      ],
    },
    catalog: {
      date: "2026-12-26",
      models: [
        {
          id: "google/gemini-2.5-flash-lite",
          providers: ["Google AI Studio"],
          capabilities: ["vision", "json_schema"] as const,
          contextLength: 1_048_576,
          zdr: true,
        },
        {
          id: "google/gemini-3.1-flash-lite",
          providers: ["Google AI Studio", "Google"],
          capabilities: ["vision", "json_schema"] as const,
          contextLength: 1_048_576,
          zdr: true,
        },
      ],
    },
    prices: {
      date: "2026-12-26",
      models: {
        "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
        "google/gemini-3.1-flash-lite": { inputPerMTokUsd: 0.25, outputPerMTokUsd: 1.5 },
      },
    },
    stageMap: STAGE_MAP,
    runSummaries: {},
    hasher: nodeHasher,
    mode: "runtime",
  })
}

function makeClock() {
  let nowMs = Date.parse("2026-12-26T12:00:00.000Z")
  return {
    now: () => new Date(nowMs),
    sleep: (ms: number) => {
      nowMs += ms
      return Promise.resolve()
    },
  }
}

function parseRequestedModel(init?: RequestInit): string {
  const raw = typeof init?.body === "string" ? init.body : "{}"
  const parsed = JSON.parse(raw) as { readonly model?: string }
  return parsed.model ?? "unknown"
}

function makeGatewayHarness(fetchImpl: typeof fetch, retryAttempts: number) {
  const clock = makeClock()
  const idGen = createNodeIdGen(clock)
  const store = createMemoryUsageStore()
  const meter = createUsageMeter({ store, clock, idGen })
  const transport = createOpenRouterTransport({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "test-key",
    retryAttempts,
    fetchImpl,
  })
  const gateway = createGateway({
    table: makeTestTable(),
    transport,
    meter,
    hasher: nodeHasher,
    clock,
    idGen,
    role: "worker",
  })
  return { store, meter, gateway }
}

function okChatResponse(model: string): Response {
  return new Response(
    JSON.stringify({
      id: "gen-ok",
      model,
      provider: "Google AI Studio",
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{\"ok\":true}" } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )
}

async function callWithPrimaryStatus(status: number, retryAttempts: number, requestId: string) {
  const requestedModels: string[] = []
  const fetchImpl: typeof fetch = (_input, init) => {
    const model = parseRequestedModel(init)
    requestedModels.push(model)
    if (model === "google/gemini-2.5-flash-lite") {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: `status ${String(status)}` } }), { status }))
    }
    return Promise.resolve(okChatResponse(model))
  }

  const { store, meter, gateway } = makeGatewayHarness(fetchImpl, retryAttempts)
  const rsv = await meter.reserve(PRINCIPAL, null, ROUTE_REQ.task, 20_000)
  if (!rsv.ok) throw new Error("expected reservation")

  const result = await gateway.call(ROUTE_REQ, CHAT_PAYLOAD, (raw) => raw, {
    signal: new AbortController().signal,
    reservation: rsv.reservation,
    source: "job",
    requestId,
  })
  return { result, requestedModels, rows: store.listLedger(PRINCIPAL.workspaceId) }
}

describe("OpenRouter client HTTP status classification", () => {
  it.each<readonly [number, FallbackReason]>([
    [401, "policy"],
    [403, "policy"],
    [402, "budget"],
  ])("classifies HTTP %d as %s without retrying or triggering fallback hops", async (status, expectedReason) => {
    const requestedModels: string[] = []
    const fetchImpl: typeof fetch = (_input, init) => {
      requestedModels.push(parseRequestedModel(init))
      return Promise.resolve(new Response(JSON.stringify({ error: { message: `status ${String(status)}` } }), { status }))
    }

    const { store, meter, gateway } = makeGatewayHarness(fetchImpl, 3)

    const rsv = await meter.reserve(PRINCIPAL, null, ROUTE_REQ.task, 20_000)
    if (!rsv.ok) throw new Error("expected reservation")

    let caught: unknown
    try {
      await gateway.call(ROUTE_REQ, CHAT_PAYLOAD, (raw) => raw, {
        signal: new AbortController().signal,
        reservation: rsv.reservation,
        source: "job",
        requestId: `req-${String(status)}`,
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(GatewayError)
    expect((caught as GatewayError).fallbackReason).toBe(expectedReason)
    // Must neither retry inside transport nor hop to the fallback model
    expect(requestedModels).toEqual(["google/gemini-2.5-flash-lite"])

    const rows = store.listLedger(PRINCIPAL.workspaceId)
    expect(rows).toHaveLength(1)
    expect(rows[0].status).toBe("error")
    expect(rows[0].fallbackReason).toBe(expectedReason)
  })

  it.each<readonly [number, FallbackReason]>([
    [404, "capability"],
    [408, "timeout"],
    [400, "http_4xx"],
    [422, "http_4xx"],
  ])("classifies HTTP %d as %s without retrying the same model and falls back to the secondary model", async (status, expectedReason) => {
    const { result, requestedModels, rows } = await callWithPrimaryStatus(status, 3, `req-fallback-${String(status)}`)

    expect(result.record.modelActual).toBe("google/gemini-3.1-flash-lite")
    expect(result.record.fallbackReason).toBe(expectedReason)
    // 1 attempt on primary (no same-model retry) + 1 attempt on fallback
    expect(requestedModels).toEqual([
      "google/gemini-2.5-flash-lite",
      "google/gemini-3.1-flash-lite",
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0].status).toBe("error")
    expect(rows[0].fallbackReason).toBe(expectedReason)
    expect(rows[1].status).toBe("ok")
    expect(rows[1].fallbackReason).toBe(expectedReason)
  })

  it("retries 503 and 429 and falls back to the secondary model with http_5xx / rate_limit", async () => {
    for (const [status, expectedReason] of [
      [503, "http_5xx"],
      [429, "rate_limit"],
    ] as const) {
      const { result, requestedModels, rows } = await callWithPrimaryStatus(status, 2, `req-transient-${String(status)}`)

      expect(result.record.modelActual).toBe("google/gemini-3.1-flash-lite")
      expect(result.record.fallbackReason).toBe(expectedReason)
      // 2 attempts on primary + 1 attempt on fallback
      expect(requestedModels).toEqual([
        "google/gemini-2.5-flash-lite",
        "google/gemini-2.5-flash-lite",
        "google/gemini-3.1-flash-lite",
      ])
      expect(rows).toHaveLength(2)
      expect(rows[0].status).toBe("error")
      expect(rows[0].fallbackReason).toBe(expectedReason)
      expect(rows[1].status).toBe("ok")
      expect(rows[1].fallbackReason).toBe(expectedReason)
    }
  })

  it("rejects remote requests without OPENROUTER_API_KEY before calling fetch, while allowing loopback without a key", async () => {
    let remoteFetchCalls = 0
    const remoteTransport = createOpenRouterTransport({
      baseUrl: "https://openrouter.ai/api/v1",
      retryAttempts: 3,
      requireApiKeyForRemote: true,
      fetchImpl: () => {
        remoteFetchCalls += 1
        return Promise.resolve(okChatResponse("google/gemini-2.5-flash-lite"))
      },
    })
    const clock = makeClock()
    const idGen = createNodeIdGen(clock)
    const store = createMemoryUsageStore()
    const meter = createUsageMeter({ store, clock, idGen })
    const gateway = createGateway({
      table: makeTestTable(),
      transport: remoteTransport,
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "worker",
    })
    const rsv = await meter.reserve(PRINCIPAL, null, ROUTE_REQ.task, 20_000)
    if (!rsv.ok) throw new Error("expected reservation")

    let caught: unknown
    try {
      await gateway.call(ROUTE_REQ, CHAT_PAYLOAD, (raw) => raw, {
        signal: new AbortController().signal,
        reservation: rsv.reservation,
        source: "job",
        requestId: "req-missing-key",
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(GatewayError)
    expect((caught as GatewayError).code).toBe("capability_unavailable")
    expect((caught as GatewayError).message).toMatch(/OPENROUTER_API_KEY/i)
    expect(remoteFetchCalls).toBe(0)

    let localFetchCalls = 0
    const localTransport = createOpenRouterTransport({
      baseUrl: "http://127.0.0.1:41234/v1",
      retryAttempts: 1,
      fetchImpl: () => {
        localFetchCalls += 1
        return Promise.resolve(okChatResponse("google/gemini-2.5-flash-lite"))
      },
    })
    const localGateway = createGateway({
      table: makeTestTable(),
      transport: localTransport,
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "worker",
    })
    const rsv2 = await meter.reserve(PRINCIPAL, null, ROUTE_REQ.task, 20_000)
    if (!rsv2.ok) throw new Error("expected reservation")
    const ok = await localGateway.call(ROUTE_REQ, CHAT_PAYLOAD, (raw) => raw, {
      signal: new AbortController().signal,
      reservation: rsv2.reservation,
      source: "job",
      requestId: "req-local-replay",
    })
    expect(localFetchCalls).toBe(1)
    expect(ok.record.status).toBe("ok")
  })
})
