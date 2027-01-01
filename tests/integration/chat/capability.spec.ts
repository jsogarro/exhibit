import { describe, expect, it, vi } from "vitest"

import { createChatHarness, makeLocalAnswerRules, makeRemoteAnswerRules } from "./helpers"

describe("GET /v1/chat/capabilities — no-charge readiness states and zero gateway attempts", () => {
  it("reports unavailable on shipped routes with zero gateway attempts, preserves standalone Ask 503 denial and working offline Search", async (ctx) => {
    const send = vi.fn().mockRejectedValue(new Error("Unexpected gateway call"))
    const h = await createChatHarness(ctx, { overrides: { gatewayTransport: { send } } })

    const capRes = await h.callApi("GET", "/v1/chat/capabilities")
    expect(capRes.status).toBe(200)
    const cap = (await capRes.json()) as Record<string, unknown>
    expect(cap).toMatchObject({
      ready: false,
      state: "unavailable",
      routeLocality: "none",
      proof: { planVerified: false, writeVerified: false },
      disclosure: {
        destinationKind: "none",
        destinationOrigin: null,
        staysLocal: ["source_pdfs", "page_images", "crops"],
      },
    })

    // Standalone Ask denial still passes on shipped routes
    const askRes = await h.callApi("POST", "/v1/asks", { body: { question: "What happened to inflation?" } })
    expect(askRes.status).toBe(503)

    // Ordinary keyword Search remains fully functional with zero gateway calls
    const searchRes = await h.callApi("GET", "/v1/search?q=inflation")
    expect(searchRes.status).toBe(200)
    expect(send).not.toHaveBeenCalled()
  })

  it("reports half_configured when only answer.plan or only answer.write is present", async (ctx) => {
    const send = vi.fn()
    const [planOnly] = makeRemoteAnswerRules()
    const h = await createChatHarness(ctx, {
      fixture: { rules: [planOnly] },
      overrides: { gatewayTransport: { send } },
    })

    const res = await h.callApi("GET", "/v1/chat/capabilities")
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ready: false,
      state: "half_configured",
      routeLocality: "none",
    })
    expect(send).not.toHaveBeenCalled()
  })

  it("reports blocked_privacy for local_only with remote routes or non-loopback CS_MODEL_BASE_URL", async (ctx) => {
    const send = vi.fn()
    const hRemote = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only" },
      overrides: { gatewayTransport: { send } },
    })
    const resRemote = await hRemote.callApi("GET", "/v1/chat/capabilities")
    expect(resRemote.status).toBe(200)
    expect(await resRemote.json()).toMatchObject({
      ready: false,
      state: "blocked_privacy",
      routeLocality: "none",
    })

    const hLocalBadUrl = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: { CS_PRIVACY_LEVEL: "local_only", CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1" },
      overrides: { gatewayTransport: { send } },
    })
    const resBadUrl = await hLocalBadUrl.callApi("GET", "/v1/chat/capabilities")
    expect(resBadUrl.status).toBe(200)
    expect(await resBadUrl.json()).toMatchObject({
      ready: false,
      state: "blocked_privacy",
      routeLocality: "none",
    })
    expect(send).not.toHaveBeenCalled()
  })

  it("reports missing_proof for copied fixture approvals, mismatched table/prompt digests, empty metrics, or missing prompt file", async (ctx) => {
    const send = vi.fn()
    const cases = [
      { name: "fixture approval", fixture: { rules: makeRemoteAnswerRules(), summaryMode: "fixture" as const } },
      { name: "mismatch tableVersion", fixture: { rules: makeRemoteAnswerRules(), summaryMode: "mismatch_table" as const } },
      { name: "mismatch promptSha256", fixture: { rules: makeRemoteAnswerRules(), summaryMode: "mismatch_prompt" as const } },
      { name: "empty metrics", fixture: { rules: makeRemoteAnswerRules(), summaryMode: "empty_metrics" as const } },
      { name: "missing prompt file", fixture: { rules: makeRemoteAnswerRules(), omitPromptFile: "answer-plan.md" as const } },
    ]
    for (const tc of cases) {
      const h = await createChatHarness(ctx, {
        fixture: tc.fixture,
        config: {
          OPENROUTER_API_KEY: "test-placeholder-token-1234",
          CS_CHAT_MAX_USD_PER_TURN: "0.50",
          CS_CHAT_MAX_USD_PER_THREAD: "2.00",
        },
        overrides: { gatewayTransport: { send } },
      })
      const res = await h.callApi("GET", "/v1/chat/capabilities")
      expect(res.status, tc.name).toBe(200)
      const body = (await res.json()) as { ready: boolean; state: string; reason: string }
      expect(body.ready, tc.name).toBe(false)
      expect(body.state, tc.name).toBe("missing_proof")
      expect(body.reason).not.toContain("test-placeholder-token-1234")
    }
    expect(send).not.toHaveBeenCalled()
  })

  it("reports missing_key for verified remote routes without OPENROUTER_API_KEY", async (ctx) => {
    const send = vi.fn()
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: {
        CS_CHAT_MAX_USD_PER_TURN: "0.50",
        CS_CHAT_MAX_USD_PER_THREAD: "2.00",
      },
      overrides: { gatewayTransport: { send } },
    })

    const res = await h.callApi("GET", "/v1/chat/capabilities")
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ready: false,
      state: "missing_key",
      routeLocality: "remote",
      proof: { planVerified: true, writeVerified: true },
    })
    expect(send).not.toHaveBeenCalled()
  })

  it("reports budget_unconfigured whenever either per-turn or per-thread finite limit is absent on a billable route", async (ctx) => {
    const send = vi.fn()
    const configs = [
      { OPENROUTER_API_KEY: "test-placeholder-token-1234" },
      { OPENROUTER_API_KEY: "test-placeholder-token-1234", CS_CHAT_MAX_USD_PER_TURN: "0.50" },
      { OPENROUTER_API_KEY: "test-placeholder-token-1234", CS_CHAT_MAX_USD_PER_THREAD: "2.00" },
      { OPENROUTER_API_KEY: "test-placeholder-token-1234", CS_CHAT_MAX_USD_PER_TURN: "", CS_CHAT_MAX_USD_PER_THREAD: "" },
    ]
    for (const config of configs) {
      const h = await createChatHarness(ctx, {
        fixture: { rules: makeRemoteAnswerRules() },
        config,
        overrides: { gatewayTransport: { send } },
      })
      const res = await h.callApi("GET", "/v1/chat/capabilities")
      expect(res.status).toBe(200)
      const body = (await res.json()) as { ready: boolean; state: string; limits: { billable: boolean } }
      expect(body.ready).toBe(false)
      expect(body.state).toBe("budget_unconfigured")
      expect(body.limits.billable).toBe(true)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it("reports budget_exhausted when workspace blocking cap or turn limit cannot cover an attempt", async (ctx) => {
    const send = vi.fn()
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: {
        OPENROUTER_API_KEY: "test-placeholder-token-1234",
        CS_CHAT_MAX_USD_PER_TURN: "0.50",
        CS_CHAT_MAX_USD_PER_THREAD: "2.00",
      },
      overrides: { gatewayTransport: { send } },
    })

    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id,scope,scope_id,period,limit_micros,mode) values (?,'workspace',?,'day',10000,'block')",
      ).run(h.principal.workspaceId, h.principal.workspaceId)
    })

    const res = await h.callApi("GET", "/v1/chat/capabilities")
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({
      ready: false,
      state: "budget_exhausted",
      routeLocality: "remote",
      limits: {
        remainingWorkspaceMicros: 10_000,
        minAttemptMicros: 50_000,
      },
    })
    expect(send).not.toHaveBeenCalled()
  })

  it("reports ready with safe origin-only disclosure, remaining limits, and destinationFingerprint for verified remote and local routes", async (ctx) => {
    const send = vi.fn()
    const secret = ["or", "chat", "secret", "value", "8888"].join("-")
    const hRemote = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: {
        OPENROUTER_API_KEY: secret,
        CS_MODEL_BASE_URL: "https://openrouter.ai/api/v1",
        CS_CHAT_MAX_USD_PER_TURN: "0.50",
        CS_CHAT_MAX_USD_PER_THREAD: "2.00",
      },
      overrides: { gatewayTransport: { send } },
    })
    const remoteRes = await hRemote.callApi("GET", "/v1/chat/capabilities")
    expect(remoteRes.status).toBe(200)
    const remoteText = await remoteRes.text()
    expect(remoteText).not.toContain(secret)
    const remoteBody = JSON.parse(remoteText) as {
      ready: boolean
      state: string
      routeLocality: string
      disclosure: { destinationOrigin: string; destinationFingerprint: string; sends: string[]; staysLocal: string[] }
      limits: { billable: boolean; turnLimitMicros: number; threadLimitMicros: number; estimatedMaxTurnMicros: number }
    }
    expect(remoteBody).toMatchObject({
      ready: true,
      state: "ready",
      routeLocality: "remote",
      disclosure: {
        destinationKind: "remote",
        destinationOrigin: "https://openrouter.ai",
        sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
        staysLocal: ["source_pdfs", "page_images", "crops"],
      },
      limits: {
        billable: true,
        turnLimitMicros: 500_000,
        threadLimitMicros: 2_000_000,
        estimatedMaxTurnMicros: 300_000,
      },
    })
    expect(remoteBody.disclosure.destinationFingerprint).toMatch(/^[0-9a-f]{64}$/)

    // Local verified zero-cost route is ready without OPENROUTER_API_KEY or USD limits
    const hLocal = await createChatHarness(ctx, {
      fixture: { rules: makeLocalAnswerRules() },
      config: {
        CS_PRIVACY_LEVEL: "local_only",
        CS_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
      },
      overrides: { gatewayTransport: { send } },
    })
    const localRes = await hLocal.callApi("GET", "/v1/chat/capabilities")
    expect(localRes.status).toBe(200)
    const localBody = (await localRes.json()) as {
      ready: boolean
      state: string
      routeLocality: string
      disclosure: { destinationKind: string; destinationOrigin: string; destinationFingerprint: string }
      limits: { billable: boolean }
    }
    expect(localBody).toMatchObject({
      ready: true,
      state: "ready",
      routeLocality: "local",
      disclosure: {
        destinationKind: "local",
        destinationOrigin: "http://127.0.0.1:11434",
      },
      limits: { billable: false },
    })
    expect(localBody.disclosure.destinationFingerprint).not.toBe(remoteBody.disclosure.destinationFingerprint)
    expect(send).not.toHaveBeenCalled()
  })
})
