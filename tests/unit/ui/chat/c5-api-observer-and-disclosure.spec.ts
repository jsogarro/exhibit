import { describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import {
  appendConversationTurn,
  createConversation,
  deleteConversation,
  getChatCapabilities,
  getConversation,
  getDocumentVersionPage,
  listConversations,
  stopConversation,
} from "../../../../ui/chat/api"
import {
  describeProgressStage,
  describeReadiness,
  formatMicrosUsd,
  isDestinationChanged,
  needsDestinationAck,
} from "../../../../ui/chat/format"
import { observeAskTurn } from "../../../../ui/chat/observer"
import type { ChatCapabilities } from "../../../../ui/chat/types"
import { CHAT_STRINGS } from "../../../../ui/strings/chat"
import { BANNED_COPY_STRINGS } from "../../../ui/fixtures/base/seed"

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function makeCapabilities(overrides: Partial<ChatCapabilities> = {}): ChatCapabilities {
  return {
    ready: true,
    state: "ready",
    reason: "Chat is ready with verified routes and finite spend limits.",
    routeLocality: "remote",
    proof: { planVerified: true, writeVerified: true, tableVersion: "2026-12-31.1" },
    disclosure: {
      destinationKind: "remote",
      destinationOrigin: "https://openrouter.ai",
      destinationFingerprint: "fp-remote-a",
      privacyLevel: "any",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Sends your question to https://openrouter.ai.",
    },
    limits: {
      billable: true,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      estimatedMaxTurnMicros: 25_000,
      minAttemptMicros: 5_000,
      remainingWorkspaceMicros: 10_000_000,
      remainingPrincipalMicros: 2_000_000,
    },
    caps: {
      maxModelCalls: 4,
      maxRetrievalRounds: 2,
      maxRetries: 1,
      timeoutMs: 30_000,
    },
    ...overrides,
  }
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(collectStrings)
  if (value && typeof value === "object") return Object.values(value).flatMap(collectStrings)
  return []
}

describe("C5 Slice 2: Chat API client, observer-only SSE + bounded polling, and disclosure/copy safety", () => {
  it("submits conversation turns as queued JSON with Idempotency-Key and expectedDestinationFingerprint, never text/event-stream", async () => {
    const seen: { url: string; method: string; accept: string | null; idem: string | null; body: unknown }[] = []
    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const headers = new Headers(init?.headers)
        seen.push({
          url,
          method: init?.method ?? "GET",
          accept: headers.get("Accept"),
          idem: headers.get("Idempotency-Key"),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
        })
        if (url === "/v1/chat/capabilities") return Promise.resolve(jsonResponse(makeCapabilities()))
        if (url === "/v1/conversations" && init?.method === "POST") {
          return Promise.resolve(jsonResponse({ id: "cnv_1", sources: [], scopeStatus: "valid" }, 201))
        }
        if (url.startsWith("/v1/conversations?")) {
          return Promise.resolve(jsonResponse({ data: [], page: { hasMore: false, nextCursor: null } }))
        }
        if (url === "/v1/conversations/cnv_1/turns") {
          return Promise.resolve(jsonResponse({ id: "trn_1", askId: "ask_1", state: "queued" }, 202))
        }
        if (url === "/v1/conversations/cnv_1/stop") {
          return Promise.resolve(jsonResponse({ conversationId: "cnv_1", stopped: true, turnId: "trn_1", askId: "ask_1", state: "canceled" }))
        }
        if (url === "/v1/conversations/cnv_1" && init?.method === "DELETE") {
          return Promise.resolve(jsonResponse({ id: "cnv_1" }))
        }
        if (url.startsWith("/v1/documents/doc_1/versions/dv_1/pages/3")) {
          return Promise.resolve(jsonResponse({ documentId: "doc_1", documentVersionId: "dv_1", pageNo: 3 }))
        }
        return Promise.resolve(jsonResponse({ id: "cnv_1", turns: [], turnsPage: { hasMore: false, nextCursor: null } }))
      },
    })

    await getChatCapabilities(client)
    await listConversations({}, client)
    await createConversation({ sources: [{ documentId: "doc_1", documentVersionId: "dv_1" }] }, client)
    await getConversation("cnv_1", {}, client)
    await appendConversationTurn(
      "cnv_1",
      { question: "What drove inflation?", expectedDestinationFingerprint: "fp-remote-a" },
      { idempotencyKey: "idem-turn-1", client },
    )
    await stopConversation("cnv_1", client)
    await deleteConversation("cnv_1", client)
    await getDocumentVersionPage(
      { documentId: "doc_1", documentVersionId: "dv_1", pageNo: 3, spanId: "spn_1", normStart: 10, normEnd: 40 },
      client,
    )

    const turnReq = seen.find((r) => r.url === "/v1/conversations/cnv_1/turns")
    expect(turnReq).toBeDefined()
    expect(turnReq?.method).toBe("POST")
    expect(turnReq?.accept).toBe("application/json")
    expect(turnReq?.accept).not.toContain("text/event-stream")
    expect(turnReq?.idem).toBe("idem-turn-1")
    expect(turnReq?.body).toEqual({
      question: "What drove inflation?",
      expectedDestinationFingerprint: "fp-remote-a",
    })

    const pageReq = seen.find((r) => r.url.startsWith("/v1/documents/doc_1/versions/dv_1/pages/3"))
    expect(pageReq?.url).toContain("spanId=spn_1")
    expect(pageReq?.url).toContain("normStart=10")
    expect(pageReq?.url).toContain("normEnd=40")
  })

  it("observes /v1/asks/{id}/events with Last-Event-ID reconnect, ignores raw claim prose, and falls back to bounded polling on 429", async () => {
    const encoder = new TextEncoder()
    const sseHeaders: (string | null)[] = []
    let sseCalls = 0
    const fetchImpl: typeof fetch = (input, init) => {
      const url = requestUrl(input)
      expect(url).toBe("/v1/asks/ask_obs_1/events")
      sseCalls += 1
      sseHeaders.push(new Headers(init?.headers).get("Last-Event-ID"))
      if (sseCalls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('id: 1\nevent: ask.searching\ndata: {"round":1}\n\n'))
            controller.enqueue(encoder.encode('id: 2\nevent: ask.claim\ndata: {"text":"UNVERIFIED PROSE SHOULD NEVER BE EMITTED"}\n\n'))
            controller.close()
          },
        })
        return Promise.resolve(new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }))
      }
      return Promise.resolve(
        new Response(JSON.stringify({ code: "rate_limited", status: 429 }), {
          status: 429,
          headers: { "Content-Type": "application/problem+json", "Retry-After": "0" },
        }),
      )
    }

    const progressLabels: string[] = []
    let pollChecks = 0
    const onRefresh = vi.fn(() => {
      pollChecks += 1
      return Promise.resolve(pollChecks >= 2)
    })

    const result = await observeAskTurn({
      askId: "ask_obs_1",
      fetchImpl,
      retryDelayMs: 5,
      pollIntervalMs: 5,
      maxPollAttempts: 5,
      onProgress: (label) => { progressLabels.push(label) },
      onRefresh,
    })

    expect(result.mode).toBe("polled")
    expect(sseHeaders).toEqual([null, "2"])
    expect(progressLabels.some((l) => l.includes("UNVERIFIED PROSE"))).toBe(false)
    expect(progressLabels.length).toBeGreaterThanOrEqual(1)
    expect(onRefresh).toHaveBeenCalledTimes(2)
  })

  it("gates remote sends before first acknowledgement and whenever destinationFingerprint changes, and stays clean of banned copy", () => {
    const remoteA = makeCapabilities()
    const remoteB = makeCapabilities({
      disclosure: { ...remoteA.disclosure, destinationFingerprint: "fp-remote-b" },
    })
    const localCap = makeCapabilities({
      routeLocality: "local",
      disclosure: { ...remoteA.disclosure, destinationKind: "local", destinationOrigin: "http://127.0.0.1:11434" },
    })

    expect(needsDestinationAck(remoteA, null)).toBe(true)
    expect(isDestinationChanged(remoteA, null)).toBe(false)
    expect(needsDestinationAck(remoteA, "fp-remote-a")).toBe(false)
    expect(needsDestinationAck(remoteB, "fp-remote-a")).toBe(true)
    expect(isDestinationChanged(remoteB, "fp-remote-a")).toBe(true)
    expect(needsDestinationAck(localCap, null)).toBe(false)

    expect(formatMicrosUsd(0)).toBe("$0.00")
    expect(formatMicrosUsd(50_000)).toBe("$0.05")
    expect(formatMicrosUsd(1_200)).toBe("$0.0012")
    expect(formatMicrosUsd(50)).toBe("<$0.0001")

    const states: ChatCapabilities["state"][] = [
      "ready",
      "unavailable",
      "half_configured",
      "blocked_privacy",
      "missing_proof",
      "missing_key",
      "budget_unconfigured",
      "budget_exhausted",
    ]
    const allUiStrings = [
      ...collectStrings(CHAT_STRINGS),
      ...states.flatMap((state) => {
        const desc = describeReadiness(makeCapabilities({ ready: state === "ready", state }))
        return [desc.title, desc.detail]
      }),
      ...["ask.started", "ask.searching", "ask.planning", "ask.writing", "ask.completed", "ask.abstained", "ask.failed"].map(
        describeProgressStage,
      ),
    ]

    for (const text of allUiStrings) {
      const lower = text.toLowerCase()
      for (const banned of BANNED_COPY_STRINGS) {
        expect(lower.includes(banned.toLowerCase()), `Found banned copy "${banned}" in "${text}"`).toBe(false)
      }
    }
  })
})
