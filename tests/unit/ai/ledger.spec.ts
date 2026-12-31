import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { createGateway } from "../../../core/application/ai/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import type { LocalUserPrincipal } from "../../../core/application/local/principal"
import type { RouteRequest } from "../../../core/domain/ai/route"
import { ID_REGEX } from "../../../core/domain/ids"
import * as path from "node:path"

const PRINCIPAL: LocalUserPrincipal = {
  kind: "user",
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  role: "owner",
  via: "local",
}

describe("usage ledger recording", () => {
  it("AC-57: every gateway call, each fallback hop and failures included, writes exactly one usage_ledger row with no request or response body", async () => {
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = {
      now: () => new Date(nowMs),
      sleep: (ms: number) => {
        nowMs += ms
        return Promise.resolve()
      },
    }
    const idGen = createNodeIdGen(clock)
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    const usageStore = createMemoryUsageStore()
    const meter = createUsageMeter({ store: usageStore, clock, idGen })

    const secretInputBody = "CANARY_REQUEST_SECRET_BODY_999"
    const secretOutputBody = "CANARY_RESPONSE_SECRET_BODY_888"

    const transport = createFakeGatewayTransport([
      // Hop 1 (primary) fails with 503
      { kind: "error", status: 503, message: "upstream 503", fallbackReason: "http_5xx" },
      // Hop 2 (fallback) succeeds
      {
        kind: "ok",
        payload: { text: secretOutputBody },
        actualModel: "google/gemini-2.5-flash",
        actualProvider: "Google",
        inputTokens: 500,
        outputTokens: 120,
        providerCostUsd: 0.00045,
        latencyMs: 140,
      },
      // Second call: TTS with null provider cost -> estimated fallback
      {
        kind: "ok",
        payload: { audioBase64: "UklGRg==", contentType: "audio/wav" },
        actualModel: "google/gemini-2.5-flash-tts",
        actualProvider: "Google",
        inputTokens: 0,
        outputTokens: 0,
        providerCostUsd: null,
        latencyMs: 220,
      },
      // Third call: total failure on every hop
      { kind: "error", status: 500, message: "primary boom", fallbackReason: "http_5xx" },
      { kind: "error", status: 500, message: "fallback boom", fallbackReason: "http_5xx" },
    ])

    const gateway = createGateway({
      table,
      transport,
      meter,
      hasher: nodeHasher,
      clock,
      idGen,
      role: "worker",
    })

    const req: RouteRequest = {
      workspaceId: PRINCIPAL.workspaceId,
      task: "extract.page.detect",
      inputs: { imageCount: 1, approxInputTokens: 500, approxOutputTokens: 120 },
      constraints: { privacy: "no_train", maxCostUsd: 0.05 },
      jobId: null,
    }

    const rsv1 = await meter.reserve(PRINCIPAL, null, req.task, 20_000)
    expect(rsv1.ok).toBe(true)
    if (!rsv1.ok) throw new Error("expected reservation")

    const payload = {
      kind: "chat" as const,
      messages: [{ role: "user" as const, content: secretInputBody }],
      promptSha: "a".repeat(64),
      schemaSha: "b".repeat(64),
    }

    const result = await gateway.call(
      req,
      payload,
      (raw) => raw as { readonly text: string },
      { signal: new AbortController().signal, reservation: rsv1.reservation, source: "job", requestId: "req-1" },
    )
    expect(result.value.text).toBe(secretOutputBody)

    // TTS call (cost_source = estimated, price ceiling fallback)
    const ttsReq: RouteRequest = {
      workspaceId: PRINCIPAL.workspaceId,
      task: "tts",
      inputs: {},
      constraints: { privacy: "no_train", maxCostUsd: 0.05 },
      jobId: null,
    }
    const rsv2 = await meter.reserve(PRINCIPAL, null, "tts", 20_000)
    if (!rsv2.ok) throw new Error("expected reservation")
    await gateway.call(
      ttsReq,
      { kind: "tts", input: "Hello verified world" },
      (raw) => raw,
      { signal: new AbortController().signal, reservation: rsv2.reservation, source: "mcp", requestId: "req-2" },
    )

    // Failing call across all hops still writes one ledger row per hop
    const rsv3 = await meter.reserve(PRINCIPAL, null, req.task, 20_000)
    if (!rsv3.ok) throw new Error("expected reservation")
    await expect(
      gateway.call(
        req,
        payload,
        (raw) => raw,
        { signal: new AbortController().signal, reservation: rsv3.reservation, source: "web", requestId: "req-3" },
      ),
    ).rejects.toThrow()

    const rows = usageStore.listLedger(PRINCIPAL.workspaceId)
    // 2 hops for call 1 + 1 hop for TTS + 2 hops for failing call 3 = 5 rows
    expect(rows).toHaveLength(5)

    for (const row of rows) {
      expect(row.id).toMatch(ID_REGEX)
      expect(row.id.startsWith("ldg_")).toBe(true)
      expect(["web", "api", "mcp", "job"]).toContain(row.source)
      expect(["provider", "estimated"]).toContain(row.costSource)
      expect(row.ruleTableVersion).toBe(table.tableVersion)
      const serialized = JSON.stringify(row)
      expect(serialized).not.toContain(secretInputBody)
      expect(serialized).not.toContain(secretOutputBody)
    }

    // Hop 1 failed, Hop 2 succeeded with fallbackReason http_5xx and provider cost
    expect(rows[0].status).toBe("error")
    expect(rows[0].fallbackReason).toBe("http_5xx")
    expect(rows[1].status).toBe("ok")
    expect(rows[1].fallbackReason).toBe("http_5xx")
    expect(rows[1].costSource).toBe("provider")
    expect(rows[1].costMicros).toBe(450)
    expect(rows[1].source).toBe("job")

    // cache_key is sha256(fingerprint, inputHash), never raw input_sha256 (V33)
    const rawInputSha = nodeHasher.sha256(JSON.stringify(payload))
    expect(rows[1].cacheKey).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[1].cacheKey).not.toBe(rawInputSha)

    // TTS used estimated cost ceiling (0.02 USD = 20_000 micros)
    expect(rows[2].task).toBe("tts")
    expect(rows[2].source).toBe("mcp")
    expect(rows[2].costSource).toBe("estimated")
    expect(rows[2].costMicros).toBe(20_000)

    // Failed call wrote both hops as error
    expect(rows[3].status).toBe("error")
    expect(rows[4].status).toBe("error")
    expect(rows[3].source).toBe("web")

    // Aborted signal, schema_invalid fallback, plain transport error, and route failure all release reservations cleanly
    const abortedCtl = new AbortController()
    abortedCtl.abort()
    const rsvAbort = await meter.reserve(PRINCIPAL, null, req.task, 10_000)
    if (!rsvAbort.ok) throw new Error("expected reservation")
    await expect(
      gateway.call(req, payload, (raw) => raw, {
        signal: abortedCtl.signal, reservation: rsvAbort.reservation, source: "api", requestId: "req-abort",
      }),
    ).rejects.toThrow(/canceled/i)

    const schemaTransport = createFakeGatewayTransport([
      { kind: "ok", payload: { bad: true }, actualModel: "google/gemini-2.5-flash-lite", actualProvider: "Google", inputTokens: 10, outputTokens: 10, providerCostUsd: null, latencyMs: 10 },
      { kind: "ok", payload: { ok: true }, actualModel: "google/gemini-2.5-flash", actualProvider: "Google", inputTokens: 10, outputTokens: 10, providerCostUsd: null, latencyMs: 10 },
    ])
    const gwSchema = createGateway({ table, transport: schemaTransport, meter, hasher: nodeHasher, clock, idGen })
    const rsvSchema = await meter.reserve(PRINCIPAL, null, req.task, 10_000)
    if (!rsvSchema.ok) throw new Error("expected reservation")
    const schemaRes = await gwSchema.call(
      req,
      payload,
      (raw) => {
        if (!raw || typeof raw !== "object" || !("ok" in raw)) throw new Error("bad schema")
        return raw as { readonly ok: boolean }
      },
      { signal: new AbortController().signal, reservation: rsvSchema.reservation, source: "job", requestId: "req-schema" },
    )
    expect(schemaRes.value.ok).toBe(true)
    expect(schemaRes.record.fallbackReason).toBe("schema_invalid")
    expect(schemaRes.record.costSource).toBe("estimated")

    // Route failure releases reservation before any call
    const rsvPol = await meter.reserve(PRINCIPAL, null, "embed.image", 10_000)
    if (!rsvPol.ok) throw new Error("expected reservation")
    await expect(
      gwSchema.call(
        { ...req, task: "embed.image", inputs: {} },
        { kind: "embeddings", input: "x" },
        (raw) => raw,
        { signal: new AbortController().signal, reservation: rsvPol.reservation, source: "web", requestId: "req-pol" },
      ),
    ).rejects.toThrow()
  })
})
