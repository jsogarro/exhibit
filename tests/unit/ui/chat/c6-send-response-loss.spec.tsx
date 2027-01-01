import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { createApiClient, type ParsedProblem } from "../../../../ui/api/client"
import type {
  ChatCapabilities,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
} from "../../../../ui/chat/types"
import { useChatSendAction, type ChatActionDeps } from "../../../../ui/chat/useChatActions"
import type { DocumentSummary } from "../../../../ui/documents/api"

const DOC_A: DocumentSummary = {
  id: "doc_1",
  sourceId: "src_1",
  locator: "macro-2024.pdf",
  title: "Macro Review 2024",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: "2024",
  publishedVersionId: "dv_1",
  itemCount: 2,
  displayState: "published",
  estimate: null,
  createdAt: "2027-01-01T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

function makeReadyCaps(): ChatCapabilities {
  return {
    ready: true,
    state: "ready",
    reason: "Ready",
    routeLocality: "remote",
    proof: { planVerified: true, writeVerified: true, tableVersion: "2027-01-01.1" },
    disclosure: {
      destinationKind: "remote",
      destinationOrigin: "https://openrouter.ai",
      destinationFingerprint: "fp-remote-c6",
      privacyLevel: "any",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Remote",
    },
    limits: {
      billable: true,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      estimatedMaxTurnMicros: 10_000,
      minAttemptMicros: 2_000,
      remainingWorkspaceMicros: 5_000_000,
      remainingPrincipalMicros: 1_000_000,
    },
    caps: { maxModelCalls: 4, maxRetrievalRounds: 2, maxRetries: 1, timeoutMs: 30_000 },
  }
}

function makeSummary(id: string): ConversationSummary {
  return {
    id,
    title: "Inflation thread",
    scopeStatus: "valid",
    scopeFingerprint: "fp-scope-1",
    sources: [
      {
        documentId: DOC_A.id,
        documentVersionId: "dv_1",
        versionNo: 1,
        title: DOC_A.title,
        locator: DOC_A.locator,
        contentRevision: "rev-1",
        status: "valid",
      },
    ],
    turnCount: 0,
    totalSettledCostMicros: 0,
    totalQuarantinedMicros: 0,
    activeTurnId: null,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  }
}

function makeQueuedTurn(conversationId: string, id: string, question: string): ConversationTurn {
  return {
    id,
    conversationId,
    seq: 1,
    question,
    state: "queued",
    askId: `ask_${id}`,
    jobId: `job_${id}`,
    retryOfTurnId: null,
    answer: null,
    coverage: null,
    exhibits: [],
    cost: {
      settledMicros: 0,
      quarantinedMicros: 0,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      reconciliationState: "none",
    },
    error: null,
    createdAt: "2027-01-01T00:01:00.000Z",
    startedAt: null,
    finishedAt: null,
  }
}

function makeDetail(id: string, turns: readonly ConversationTurn[]): ConversationDetail {
  return {
    ...makeSummary(id),
    turnCount: turns.length,
    activeTurnId: turns.find((t) => t.state === "queued" || t.state === "running")?.id ?? null,
    turns: [...turns],
    turnsPage: { hasMore: false, nextCursor: null },
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  return input instanceof URL ? input.toString() : input.url
}

function jsonReply(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function makeActionDeps(overrides: Partial<ChatActionDeps> & { readonly client: ChatActionDeps["client"] }): ChatActionDeps {
  return {
    capabilities: makeReadyCaps(),
    ackedFingerprint: "fp-remote-c6",
    publishedDocs: [DOC_A],
    selectedDocIds: [DOC_A.id],
    activeThread: null,
    activeTurn: null,
    activeThreadIdRef: { current: null },
    draft: "What drove inflation?",
    setDraft: vi.fn(),
    setProblem: vi.fn(),
    setConversations: vi.fn(),
    loadThread: vi.fn(() => Promise.resolve(null)),
    clearActiveThread: vi.fn(),
    refreshCapabilities: vi.fn(() => Promise.resolve()),
    ...overrides,
  }
}

describe("C6 safe handling of response loss after accepted send", () => {
  it("reconciles via loadThread when a turn POST response is lost after server acceptance without duplicating work", async () => {
    const existing = makeDetail("cnv_1", [])
    const acceptedTurn = makeQueuedTurn("cnv_1", "trn_accepted", "What drove inflation?")
    const seenKeys: string[] = []
    let acceptedOnServer = false

    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? ""
        if (url === "/v1/conversations/cnv_1/turns") {
          seenKeys.push(key)
          acceptedOnServer = true
          return Promise.reject(new TypeError("Failed to fetch"))
        }
        return Promise.resolve(jsonReply({}, 404))
      },
    })

    const setDraft = vi.fn()
    const setProblem = vi.fn()
    const loadThread = vi.fn(() =>
      Promise.resolve(acceptedOnServer ? makeDetail("cnv_1", [acceptedTurn]) : existing),
    )
    const deps = makeActionDeps({
      client,
      activeThread: existing,
      activeThreadIdRef: { current: existing.id },
      setDraft,
      setProblem,
      loadThread,
    })

    const { result } = renderHook(() => useChatSendAction(deps))
    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(seenKeys).toHaveLength(1)
    expect(loadThread).toHaveBeenCalledWith("cnv_1", "none")
    expect(setDraft).toHaveBeenCalledWith("")
    expect(setProblem).toHaveBeenLastCalledWith(null)
  })

  it("reuses the created thread ID and exact Idempotency-Key when both POST response and reload drop offline", async () => {
    const createdSummary = makeSummary("cnv_created")
    const createdTurn = makeQueuedTurn("cnv_created", "trn_once", "What drove inflation?")
    let createCalls = 0
    const turnKeys: string[] = []
    const turnsByKey = new Map<string, ConversationTurn>()
    let failTurnPost = true

    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? ""
        if (url === "/v1/conversations" && init?.method === "POST") {
          createCalls += 1
          return Promise.resolve(jsonReply(createdSummary, 201))
        }
        if (url === "/v1/conversations/cnv_created/turns" && init?.method === "POST") {
          turnKeys.push(key)
          const existingTurn = turnsByKey.get(key)
          const turn = existingTurn ?? createdTurn
          turnsByKey.set(key, turn)
          if (failTurnPost) {
            return Promise.reject(new TypeError("Connection reset"))
          }
          return Promise.resolve(jsonReply(turn, 202))
        }
        return Promise.resolve(jsonReply({}, 404))
      },
    })

    const setDraft = vi.fn()
    const problems: (ParsedProblem | null)[] = []
    const setProblem = vi.fn((p: ParsedProblem | null) => { problems.push(p) })
    let reloadWorks = false
    const loadThread = vi.fn((id: string) =>
      Promise.resolve(reloadWorks ? makeDetail(id, [createdTurn]) : null),
    )

    const deps = makeActionDeps({ client, setDraft, setProblem, loadThread })
    const { result } = renderHook(() => useChatSendAction(deps))

    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(createCalls).toBe(1)
    expect(turnKeys).toHaveLength(1)
    expect(setDraft).not.toHaveBeenCalledWith("")
    expect(problems.at(-1)?.code).toBe("offline")

    failTurnPost = false
    reloadWorks = true
    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(createCalls).toBe(1)
    expect(turnKeys).toHaveLength(2)
    expect(turnKeys[1]).toBe(turnKeys[0])
    expect(turnsByKey.size).toBe(1)
    expect(setDraft).toHaveBeenCalledWith("")
  })

  it("uses a fresh Idempotency-Key after a definitive 409 server rejection", async () => {
    const existing = makeDetail("cnv_2", [])
    const turnKeys: string[] = []
    let attempt = 0

    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? ""
        if (url === "/v1/conversations/cnv_2/turns") {
          attempt += 1
          turnKeys.push(key)
          if (attempt === 1) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ code: "destination_changed", status: 409, title: "Conflict", detail: "Changed" }),
                { status: 409, headers: { "Content-Type": "application/problem+json" } },
              ),
            )
          }
          return Promise.resolve(jsonReply(makeQueuedTurn("cnv_2", "trn_ok", "What drove inflation?"), 202))
        }
        return Promise.resolve(jsonReply({}, 404))
      },
    })

    const deps = makeActionDeps({
      client,
      activeThread: existing,
      activeThreadIdRef: { current: existing.id },
      loadThread: vi.fn(() => Promise.resolve(makeDetail("cnv_2", [makeQueuedTurn("cnv_2", "trn_ok", "What drove inflation?")]))),
    })

    const { result } = renderHook(() => useChatSendAction(deps))
    await act(async () => {
      await result.current.sendQuestion()
    })
    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(turnKeys).toHaveLength(2)
    expect(turnKeys[1]).not.toBe(turnKeys[0])
  })

  it("does not clear the draft when reload sees an unrelated turn from another tab", async () => {
    const existing = makeDetail("cnv_tab", [])
    const otherTabTurn = makeQueuedTurn("cnv_tab", "trn_other_tab", "Unrelated question from tab B")
    const seenKeys: string[] = []

    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? ""
        if (url === "/v1/conversations/cnv_tab/turns") {
          seenKeys.push(key)
          return Promise.reject(new TypeError("Failed to fetch"))
        }
        return Promise.resolve(jsonReply({}, 404))
      },
    })

    const setDraft = vi.fn()
    const problems: (ParsedProblem | null)[] = []
    const setProblem = vi.fn((p: ParsedProblem | null) => { problems.push(p) })
    const loadThread = vi.fn(() => Promise.resolve(makeDetail("cnv_tab", [otherTabTurn])))

    const deps = makeActionDeps({
      client,
      activeThread: existing,
      activeThreadIdRef: { current: existing.id },
      draft: "My tab A question",
      setDraft,
      setProblem,
      loadThread,
    })

    const { result } = renderHook(() => useChatSendAction(deps))
    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(seenKeys).toHaveLength(1)
    expect(loadThread).toHaveBeenCalledWith("cnv_tab", "none")
    expect(setDraft).not.toHaveBeenCalledWith("")
    expect(problems.at(-1)?.code).toBe("offline")
  })

  it("preserves the same turn Idempotency-Key after thread creation when reload sets an empty activeThread", async () => {
    const createdSummary = makeSummary("cnv_delayed")
    const delayedTurn = makeQueuedTurn("cnv_delayed", "trn_delayed", "What drove inflation?")
    let createCalls = 0
    const turnKeys: string[] = []
    let failTurnPost = true

    const client = createApiClient({
      fetchImpl: (input, init) => {
        const url = requestUrl(input)
        const key = new Headers(init?.headers).get("Idempotency-Key") ?? ""
        if (url === "/v1/conversations" && init?.method === "POST") {
          createCalls += 1
          return Promise.resolve(jsonReply(createdSummary, 201))
        }
        if (url === "/v1/conversations/cnv_delayed/turns" && init?.method === "POST") {
          turnKeys.push(key)
          if (failTurnPost) return Promise.reject(new TypeError("Socket hang up"))
          return Promise.resolve(jsonReply(delayedTurn, 202))
        }
        return Promise.resolve(jsonReply({}, 404))
      },
    })

    const setDraft = vi.fn()
    const emptyCreatedDetail = makeDetail("cnv_delayed", [])
    const loadThread = vi.fn(() => Promise.resolve(failTurnPost ? emptyCreatedDetail : makeDetail("cnv_delayed", [delayedTurn])))

    const initialDeps = makeActionDeps({ client, setDraft, loadThread })
    const { result, rerender } = renderHook(
      (props: ChatActionDeps) => useChatSendAction(props),
      { initialProps: initialDeps },
    )

    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(createCalls).toBe(1)
    expect(turnKeys).toHaveLength(1)
    expect(setDraft).not.toHaveBeenCalledWith("")

    failTurnPost = false
    rerender(
      makeActionDeps({
        client,
        activeThread: emptyCreatedDetail,
        activeThreadIdRef: { current: emptyCreatedDetail.id },
        setDraft,
        loadThread,
      }),
    )

    await act(async () => {
      await result.current.sendQuestion()
    })

    expect(createCalls).toBe(1)
    expect(turnKeys).toHaveLength(2)
    expect(turnKeys[1]).toBe(turnKeys[0])
    expect(setDraft).toHaveBeenCalledWith("")
  })
})
