import { describe, expect, it } from "vitest"

import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { readAskSettledCostMicros } from "../../../core/application/ask/store"
import { drainWorkerJobs } from "../ingest/helpers"
import { createChatHarness, makeRemoteAnswerRules } from "./helpers"

describe("C1 Chat budget enforcement, settlement, and payload privacy", () => {
  it("enforces finite turn budget mid-turn, records settled cost, leaves zero holds, and keeps Chat payloads free of crops/images/secrets", async (ctx) => {
    const fakeSecret = ["or", "c1", "integration", "secret", "4242"].join("-")
    const transport = createFakeGatewayTransport((req) => {
      if (req.task === "answer.plan") {
        return {
          kind: "ok",
          payload: { text: JSON.stringify({ requested: [], nextQuery: null }), finishReason: "STOP" },
          actualModel: req.model,
          actualProvider: "Google AI Studio",
          inputTokens: 120,
          outputTokens: 30,
          providerCostUsd: 0.04,
          latencyMs: 15,
        }
      }
      return {
        kind: "ok",
        payload: { text: JSON.stringify({ sentences: [] }), finishReason: "STOP" },
        actualModel: req.model,
        actualProvider: "Google AI Studio",
        inputTokens: 100,
        outputTokens: 20,
        providerCostUsd: 0.04,
        latencyMs: 15,
      }
    })

    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: {
        OPENROUTER_API_KEY: fakeSecret,
        CS_CHAT_MAX_USD_PER_TURN: "0.06",
        CS_CHAT_MAX_USD_PER_THREAD: "0.50",
      },
      overrides: { gatewayTransport: transport },
    })

    // Pre-Send capability shows ready with exact finite turn and thread caps
    const preCap = await h.callApi("GET", "/v1/chat/capabilities")
    expect(preCap.status).toBe(200)
    expect(await preCap.json()).toMatchObject({
      ready: true,
      state: "ready",
      limits: {
        billable: true,
        turnLimitMicros: 60_000,
        threadLimitMicros: 500_000,
        minAttemptMicros: 50_000,
      },
    })
    expect(transport.requests).toHaveLength(0)

    // Seed a published PDF and create a scoped conversation
    const wsId = h.principal.workspaceId
    const now = "2027-01-01T12:00:00.000Z"
    const srcId = h.container.idGen.next("src")
    const docId = h.container.idGen.next("doc")
    const dvId = h.container.idGen.next("dv")
    await h.writer.write((db) => {
      db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 64, 'application/pdf', ?, ?)").run(wsId, "a".repeat(64), "a".repeat(64), now)
      db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'U', '{}', ?)").run(wsId, srcId, now)
      db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'inf.pdf', 'Inflation', ?)").run(wsId, docId, srcId, now)
      db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at) values (?, ?, ?, 1, ?, 64, 1, 'published', 1, ?, ?)").run(wsId, dvId, docId, "a".repeat(64), now, now)
      db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
      db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, dvId)
    })
    const convRes = await h.callApi("POST", "/v1/conversations", {
      body: { sources: [{ documentId: docId, documentVersionId: dvId }] },
    })
    expect(convRes.status).toBe(201)
    const conv = (await convRes.json()) as { readonly id: string }

    // Start turn: plan spends $0.04 (40,000 micros); write needs $0.05 (50,000 micros) > remaining $0.02 -> stopped before write!
    const created = await h.callApi("POST", `/v1/conversations/${conv.id}/turns`, {
      body: { question: "What happened to inflation?" },
    })
    expect(created.status).toBe(202)
    const { askId: id } = (await created.json()) as { readonly askId: string }

    await drainWorkerJobs(h.container)

    expect(transport.requests).toHaveLength(1)
    expect(transport.requests[0]?.task).toBe("answer.plan")

    // Verify captured Chat payload adheres strictly to privacy allowlist
    const serializedReq = JSON.stringify(transport.requests[0]?.payload)
    expect(serializedReq).not.toContain(fakeSecret)
    expect(serializedReq).not.toContain("cropUrl")
    expect(serializedReq).not.toContain("image_url")
    expect(serializedReq).not.toContain("data:image/")
    expect(serializedReq).not.toContain("%PDF-")
    expect(serializedReq).not.toContain('"tools"')

    // Unanswered turn due to budget cap is explicitly abstained with capReached: "budget"
    const askRes = await h.callApi("GET", `/v1/asks/${id}`)
    expect(askRes.status).toBe(200)
    const askBody = (await askRes.json()) as { readonly state: string; readonly answer: { readonly state: string; readonly capReached?: string } | null }
    expect(askBody.state).toBe("abstained")
    expect(askBody.answer).toMatchObject({ state: "abstained", capReached: "budget" })

    // Settled cost matches actual spend (40,000 micros) and zero holds remain
    expect(readAskSettledCostMicros(h.writer, h.principal, id)).toBe(40_000)
    const openHolds = h.writer.readOnly((db) =>
      db.prepare("select id from usage_reservation where workspace_id=? and state='held'").all(h.principal.workspaceId),
    )
    expect(openHolds).toEqual([])
  })

  it("reaps expired reservations on worker restart recovery and restores remaining capability budget", async (ctx) => {
    let nowMs = Date.parse("2027-01-01T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    const h = await createChatHarness(ctx, {
      fixture: { rules: makeRemoteAnswerRules() },
      config: {
        OPENROUTER_API_KEY: "test-placeholder-token-1234",
        CS_CHAT_MAX_USD_PER_TURN: "0.50",
        CS_CHAT_MAX_USD_PER_THREAD: "2.00",
      },
      overrides: { clock },
    })

    await h.writer.write((db) => {
      db.prepare(
        "insert into usage_limit (workspace_id,scope,scope_id,period,limit_micros,mode) values (?,'workspace',?,'day',60000,'block')",
      ).run(h.principal.workspaceId, h.principal.workspaceId)
    })

    // Simulate a crashed worker leaving a 50,000 micro hold -> capability reports budget_exhausted
    const hold = await h.container.usageMeter.reserve(h.principal, null, "answer.plan", 50_000)
    expect(hold.ok).toBe(true)

    const blockedRes = await h.callApi("GET", "/v1/chat/capabilities")
    expect(await blockedRes.json()).toMatchObject({
      ready: false,
      state: "budget_exhausted",
      limits: { remainingWorkspaceMicros: 10_000 },
    })

    // Advance past reservation TTL and reap on restart -> budget restored to 60,000 micros and Chat ready again
    nowMs += 6 * 60_000
    expect(await h.container.usageMeter.reapExpired()).toBe(1)

    const recoveredRes = await h.callApi("GET", "/v1/chat/capabilities")
    expect(await recoveredRes.json()).toMatchObject({
      ready: true,
      state: "ready",
      limits: { remainingWorkspaceMicros: 60_000 },
    })
  })
})
