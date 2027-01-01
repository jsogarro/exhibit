import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { ChatPageClient } from "../../../../ui/chat/ChatPageClient"
import type {
  ChatCapabilities,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  DocumentVersionPage,
} from "../../../../ui/chat/types"
import type { DocumentSummary } from "../../../../ui/documents/api"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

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

const DOC_1: DocumentSummary = {
  id: "doc_01INFLATION0000000000001",
  sourceId: "src_01",
  locator: "reports/inflation-2025.pdf",
  title: "Inflation Report 2025",
  publisherId: "pub_01",
  publisherName: "Central Bank",
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: "Q4 2025",
  editionPeriod: "2025-12",
  publishedVersionId: "dv_01INFLATION0000000000001",
  itemCount: 2,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const DOC_2: DocumentSummary = {
  id: "doc_01GROWTH0000000000000002",
  sourceId: "src_01",
  locator: "reports/growth-2025.pdf",
  title: "Growth Outlook 2025",
  publisherId: "pub_01",
  publisherName: "Central Bank",
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: "2025",
  editionPeriod: "2025-11",
  publishedVersionId: "dv_01GROWTH0000000000000002",
  itemCount: 1,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-21T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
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
      destinationFingerprint: "fp-remote-1",
      privacyLevel: "any",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Sends question and permitted excerpts to https://openrouter.ai.",
    },
    limits: {
      billable: true,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      estimatedMaxTurnMicros: 20_000,
      minAttemptMicros: 5_000,
      remainingWorkspaceMicros: 5_000_000,
      remainingPrincipalMicros: 1_000_000,
    },
    caps: { maxModelCalls: 4, maxRetrievalRounds: 2, maxRetries: 1, timeoutMs: 30_000 },
    ...overrides,
  }
}

function makeSummary(id: string, title: string, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title,
    scopeStatus: "valid",
    scopeFingerprint: "scope-fp-1",
    sources: [
      {
        documentId: DOC_1.id,
        documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
        versionNo: 1,
        title: DOC_1.title,
        locator: DOC_1.locator,
        contentRevision: "rev-1",
        status: "valid",
      },
    ],
    turnCount: 1,
    totalSettledCostMicros: 2_500,
    totalQuarantinedMicros: 0,
    activeTurnId: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    updatedAt: "2026-12-31T01:05:00.000Z",
    ...overrides,
  }
}

function makeCompletedTurn(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    id: "trn_01DONE",
    conversationId: "cnv_01",
    seq: 1,
    question: "What drove inflation and show the chart and table?",
    state: "completed",
    askId: "ask_01DONE",
    jobId: "job_01DONE",
    retryOfTurnId: null,
    answer: {
      askId: "ask_01DONE",
      state: "answered",
      sentences: [
        {
          id: "s1",
          text: '"Core services inflation slowed in Q4." (Inflation Report 2025, p. 4).',
          refs: [],
          spanRefs: [
            {
              spanId: "spn_01",
              documentId: DOC_1.id,
              documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
              documentTitle: "Inflation Report 2025",
              editionPeriod: "2025-12",
              pageNo: 4,
              textSha256: "a".repeat(64),
              normStart: 0,
              normEnd: 37,
              origStart: 0,
              origEnd: 37,
              quote: "Core services inflation slowed in Q4.",
              highlight: {
                status: "mapped",
                boxes: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.05 }],
                pageWidthPt: 612,
                pageHeightPt: 792,
                rotation: 0,
              },
            },
          ],
          estimated: false,
        },
        {
          id: "s2",
          text: '"Headline CPI averaged 2.8%." (Inflation Report 2025, p. 5).',
          refs: [],
          spanRefs: [
            {
              spanId: "spn_02",
              documentId: DOC_1.id,
              documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
              documentTitle: "Inflation Report 2025",
              editionPeriod: "2025-12",
              pageNo: 5,
              textSha256: "b".repeat(64),
              normStart: 0,
              normEnd: 28,
              origStart: 0,
              origEnd: 28,
              quote: "Headline CPI averaged 2.8%.",
              highlight: {
                status: "quote_only",
                boxes: [],
                pageWidthPt: 612,
                pageHeightPt: 792,
                rotation: 0,
                reason: "ambiguous_match",
              },
            },
          ],
          estimated: false,
        },
      ],
      withheld: {
        count: 0,
        byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 },
      },
      coverage: { requested: ["inflation"], found: ["inflation"], missing: [], inaccessible: 0, excludedSuspect: [] },
      exhibitCoverage: { requestedTypes: ["chart", "table"], foundTypes: ["chart", "table"], missingTypes: [], droppedCount: 0 },
    },
    coverage: { requested: ["inflation"], found: ["inflation"], missing: [], inaccessible: 0, excludedSuspect: [] },
    exhibits: [
      {
        itemId: "itm_chart_1",
        itemVersionId: "itv_chart_1",
        documentId: DOC_1.id,
        documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
        kind: "chart",
        title: "Core Inflation Trend",
        caption: "Quarterly YoY %",
        documentTitle: "Inflation Report 2025",
        publisher: "Central Bank",
        editionLabel: "Q4 2025",
        editionPeriod: "2025-12",
        pageNo: 4,
        bbox: { x: 0.1, y: 0.3, w: 0.8, h: 0.4 },
        contentRevision: "rev-1",
        cropSha256: null,
        cropUrl: "/v1/items/itm_chart_1/crop?version=itv_chart_1",
        copyPngUrl: "/v1/items/itm_chart_1/export?format=png&view=crop&version=itv_chart_1",
        citationUrl: "/v1/items/itm_chart_1/citation?version=itv_chart_1",
        sourceUrl: "/v1/items/itm_chart_1/source?version=itv_chart_1",
        pageUrl: "/v1/documents/doc_01/versions/dv_01/pages/4",
        pdfUrl: "/v1/documents/doc_01/versions/dv_01/pdf#page=4",
        citationText: "Inflation Report 2025, p. 4",
        actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
      },
      {
        itemId: "itm_table_1",
        itemVersionId: "itv_table_1",
        documentId: DOC_1.id,
        documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
        kind: "table",
        title: "Inflation Components Table",
        caption: "Table 2",
        documentTitle: "Inflation Report 2025",
        publisher: "Central Bank",
        editionLabel: "Q4 2025",
        editionPeriod: "2025-12",
        pageNo: 5,
        bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.5 },
        contentRevision: "rev-1",
        cropSha256: null,
        cropUrl: "/v1/items/itm_table_1/crop?version=itv_table_1",
        copyPngUrl: "/v1/items/itm_table_1/export?format=png&view=crop&version=itv_table_1",
        citationUrl: "/v1/items/itm_table_1/citation?version=itv_table_1",
        sourceUrl: "/v1/items/itm_table_1/source?version=itv_table_1",
        pageUrl: "/v1/documents/doc_01/versions/dv_01/pages/5",
        pdfUrl: "/v1/documents/doc_01/versions/dv_01/pdf#page=5",
        citationText: "Inflation Report 2025, p. 5",
        actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
      },
    ],
    cost: {
      settledMicros: 2_500,
      quarantinedMicros: 0,
      turnLimitMicros: 50_000,
      threadLimitMicros: 500_000,
      reconciliationState: "none",
    },
    error: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    startedAt: "2026-12-31T01:00:01.000Z",
    finishedAt: "2026-12-31T01:00:03.000Z",
    ...overrides,
  }
}

function buildPageData(pageNo: 4 | 5): DocumentVersionPage {
  const mapped = pageNo === 4
  return {
    documentId: DOC_1.id,
    documentVersionId: DOC_1.publishedVersionId ?? "dv_01",
    documentTitle: "Inflation Report 2025",
    publisher: "Central Bank",
    editionLabel: "Q4 2025",
    editionPeriod: "2025-12",
    pageNo,
    pageCount: 10,
    widthPt: 612,
    heightPt: 792,
    rotation: 0,
    pageStatus: "ok",
    hasText: true,
    textSha256: (mapped ? "a" : "b").repeat(64),
    pageAssetId: mapped ? "ast_4" : "ast_5",
    pageImageUrl: mapped ? "/v1/assets/ast_4" : "/v1/assets/ast_5",
    pdfUrl: `/v1/documents/doc_01/versions/dv_01/pdf#page=${String(pageNo)}`,
    snippet: mapped ? "Core services inflation slowed in Q4." : "Headline CPI averaged 2.8%.",
    highlight: mapped
      ? { status: "mapped", boxes: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.05 }], pageWidthPt: 612, pageHeightPt: 792, rotation: 0 }
      : { status: "quote_only", boxes: [], pageWidthPt: 612, pageHeightPt: 792, rotation: 0, reason: "ambiguous_match" },
  }
}

function makeCompletedSseResponse(): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('id: 1\nevent: ask.searching\ndata: {}\n\n'))
      controller.enqueue(encoder.encode('id: 2\nevent: ask.completed\ndata: {"state":"completed"}\n\n'))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
}

function renderChat(fetchImpl: typeof fetch) {
  const client = createApiClient({ fetchImpl })
  return render(
    <SlotsContext.Provider value={EMPTY_SLOTS}>
      <DialogStackProvider>
        <ToastProvider>
          <ChatPageClient client={client} fetchImpl={fetchImpl} />
        </ToastProvider>
      </DialogStackProvider>
    </SlotsContext.Provider>,
  )
}

afterEach(() => {
  window.localStorage.clear()
  window.history.replaceState(null, "", "/chat")
  vi.restoreAllMocks()
})

function matchStaticChatRoute(url: string): Response | null {
  if (url === "/v1/chat/capabilities") return jsonResponse(makeCapabilities())
  if (url === "/v1/library") return jsonResponse({ data: [DOC_1, DOC_2] })
  if (url.includes("/pages/4")) return jsonResponse(buildPageData(4))
  if (url.includes("/pages/5")) return jsonResponse(buildPageData(5))
  return null
}

interface RemoteFlowState {
  readonly createdSummary: ConversationSummary
  readonly queuedTurn: ConversationTurn
  readonly doneTurn: ConversationTurn
  readonly turnBodies: unknown[]
  turnCompleted: boolean
}

function matchConversationPost(
  state: RemoteFlowState,
  req: { readonly url: string; readonly body?: BodyInit | null },
): Response | null {
  if (req.url === "/v1/conversations") return jsonResponse(state.createdSummary, 201)
  if (req.url === "/v1/conversations/cnv_01/turns") {
    state.turnBodies.push(typeof req.body === "string" ? JSON.parse(req.body) : null)
    return jsonResponse(state.queuedTurn, 202)
  }
  return null
}

function matchConversationRoute(
  state: RemoteFlowState,
  req: { readonly url: string; readonly method: string; readonly body?: BodyInit | null },
): Response | null {
  if (req.method === "POST") return matchConversationPost(state, req)
  if (req.url.startsWith("/v1/conversations/cnv_01")) {
    return jsonResponse({
      ...state.createdSummary,
      activeTurnId: state.turnCompleted ? null : state.queuedTurn.id,
      turns: [state.turnCompleted ? state.doneTurn : state.queuedTurn],
      turnsPage: { hasMore: false, nextCursor: null },
    } satisfies ConversationDetail)
  }
  if (req.url.startsWith("/v1/conversations")) {
    return jsonResponse({ data: [], page: { hasMore: false, nextCursor: null } })
  }
  return null
}

function createRemoteFlowFetch(params: Omit<RemoteFlowState, "turnCompleted">): typeof fetch {
  const state: RemoteFlowState = { ...params, turnCompleted: false }
  return (input, init) => {
    const url = requestUrl(input)
    const method = init?.method ?? "GET"
    const res = matchStaticChatRoute(url) ?? matchConversationRoute(state, { url, method, body: init?.body })
    if (res) return Promise.resolve(res)
    if (url === `/v1/asks/${state.queuedTurn.askId}/events`) {
      state.turnCompleted = true
      return Promise.resolve(makeCompletedSseResponse())
    }
    return Promise.resolve(jsonResponse({}, 404))
  }
}

describe("C5 Slice 3: Chat UI experience, viewers, disclosure, pagination and stale-fetch guards", () => {
  it("shows actionable unavailable state with local Search link preserving draft and blocks Send", async () => {
    window.history.replaceState(null, "", "/chat")
    const postCalls: string[] = []
    const fetchImpl: typeof fetch = (input, init) => {
      const url = requestUrl(input)
      if ((init?.method ?? "GET") !== "GET") postCalls.push(url)
      if (url === "/v1/chat/capabilities") {
        return Promise.resolve(
          jsonResponse(
            makeCapabilities({
              ready: false,
              state: "unavailable",
              routeLocality: "none",
              disclosure: {
                destinationKind: "none",
                destinationOrigin: null,
                destinationFingerprint: "fp-none",
                privacyLevel: "local_only",
                sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
                staysLocal: ["source_pdfs", "page_images", "crops"],
                summary: "Unavailable",
              },
            }),
          ),
        )
      }
      if (url === "/v1/library") return Promise.resolve(jsonResponse({ data: [DOC_1] }))
      if (url.startsWith("/v1/conversations")) return Promise.resolve(jsonResponse({ data: [], page: { hasMore: false, nextCursor: null } }))
      return Promise.resolve(jsonResponse({}, 404))
    }

    renderChat(fetchImpl)

    await screen.findByText("Chat is not enabled")
    const composer = screen.getByLabelText(/Ask a question/i)
    fireEvent.change(composer, { target: { value: "housing prices" } })

    const searchLink = screen.getByRole("link", { name: "Search locally" })
    expect(searchLink.getAttribute("href")).toBe("/?q=housing+prices")
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send" }).disabled).toBe(true)
    expect(postCalls).toEqual([])
  })

  it("gates remote send on destination disclosure & changes, sends on Enter (not Shift+Enter), renders prose citations, page viewer (mapped + quote-only) and inline chart & table cards", async () => {
    window.history.replaceState(null, "", `/chat?docs=${encodeURIComponent(DOC_1.id)}`)
    const createdSummary = makeSummary("cnv_01", "What drove inflation?")
    const queuedTurn = makeCompletedTurn({
      id: "trn_01QUEUED",
      state: "queued",
      answer: null,
      exhibits: [],
      finishedAt: null,
    })
    const doneTurn = makeCompletedTurn({ id: "trn_01QUEUED" })
    const turnBodies: unknown[] = []
    const fetchImpl = createRemoteFlowFetch({ createdSummary, queuedTurn, doneTurn, turnBodies })

    renderChat(fetchImpl)

    // Pre-selected from ?docs=... and gated on first remote destination disclosure
    await screen.findByText("Review what leaves this computer before sending")
    expect(screen.getByText(/Inflation Report 2025/)).toBeTruthy()
    const sendBtn = screen.getByRole<HTMLButtonElement>("button", { name: "Send" })
    const composer = screen.getByLabelText<HTMLTextAreaElement>(/Ask a question/i)
    fireEvent.change(composer, { target: { value: "What drove inflation?" } })
    expect(sendBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole("button", { name: /I understand/i }))
    expect(sendBtn.disabled).toBe(false)

    // Shift+Enter does not submit
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true })
    expect(turnBodies).toHaveLength(0)

    // Enter submits queued JSON turn with destination fingerprint
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: false })

    await screen.findByText(/Core services inflation slowed in Q4/i)
    expect(turnBodies).toEqual([
      { question: "What drove inflation?", expectedDestinationFingerprint: "fp-remote-1" },
    ])

    // Inline chart & table exhibit cards both render
    expect(screen.getByText("Core Inflation Trend")).toBeTruthy()
    expect(screen.getByText("Inflation Components Table")).toBeTruthy()

    // Click mapped prose citation chip [1] -> page viewer opens with highlight box, close restores focus to chip
    const chip1 = screen.getByRole("button", { name: /Citation 1:/i })
    chip1.focus()
    fireEvent.click(chip1)
    const viewer = await screen.findByTestId("chat-page-viewer")
    await within(viewer).findByTestId("chat-highlight-box")
    fireEvent.click(within(viewer).getByRole("button", { name: "Close" }))
    await waitFor(() => {
      expect(screen.queryByTestId("chat-page-viewer")).toBeNull()
      expect(document.activeElement).toBe(chip1)
    })

    // Click quote_only prose citation chip [2] -> page viewer renders exact quote without speculative boxes
    const chip2 = screen.getByRole("button", { name: /Citation 2:/i })
    fireEvent.click(chip2)
    const viewer2 = await screen.findByTestId("chat-page-viewer")
    await within(viewer2).findByText(/Headline CPI averaged 2\.8%/i)
    expect(within(viewer2).queryByTestId("chat-highlight-box")).toBeNull()
    expect(within(viewer2).getByText(/Exact word-box highlight was unavailable/i)).toBeTruthy()
  })

  it("follows turnsPage.nextCursor to reach active/latest turns on paginated threads and guards stale fetches when switching threads", async () => {
    window.history.replaceState(null, "", "/chat?thread=cnv_paged")
    const pagedSummary = makeSummary("cnv_paged", "Long thread", { turnCount: 2, activeTurnId: "trn_page2" })
    const fastSummary = makeSummary("cnv_fast", "Quick thread", { turnCount: 1, activeTurnId: null })
    const turn1 = makeCompletedTurn({ id: "trn_page1", conversationId: "cnv_paged", seq: 1, question: "First turn on page 1" })
    const turn2 = makeCompletedTurn({
      id: "trn_page2",
      conversationId: "cnv_paged",
      seq: 51,
      question: "Latest active turn on page 2",
      state: "running",
      askId: "ask_page2",
      answer: null,
      exhibits: [],
    })
    const fastTurn = makeCompletedTurn({
      id: "trn_fast1",
      conversationId: "cnv_fast",
      seq: 1,
      question: "Fast thread question",
    })

    let resolveSlowPage2!: (res: Response) => void
    let slowFirstLoadDone = false
    const observedAskIds: string[] = []

    const localCap = makeCapabilities({
      routeLocality: "local",
      disclosure: { ...makeCapabilities().disclosure, destinationKind: "local", destinationOrigin: "http://127.0.0.1:11434" },
    })

    const fetchPagedThread = (url: string): Promise<Response> => {
      if (!url.includes("cursor=1")) {
        return Promise.resolve(jsonResponse({ ...pagedSummary, turns: [turn1], turnsPage: { hasMore: true, nextCursor: "1" } }))
      }
      if (!slowFirstLoadDone) {
        slowFirstLoadDone = true
        return Promise.resolve(jsonResponse({ ...pagedSummary, turns: [turn2], turnsPage: { hasMore: false, nextCursor: null } }))
      }
      return new Promise<Response>((resolve) => { resolveSlowPage2 = resolve })
    }

    const fetchImpl: typeof fetch = (input) => {
      const url = requestUrl(input)
      if (url === "/v1/chat/capabilities") return Promise.resolve(jsonResponse(localCap))
      if (url === "/v1/library") return Promise.resolve(jsonResponse({ data: [DOC_1] }))
      if (url.startsWith("/v1/conversations?")) {
        return Promise.resolve(jsonResponse({ data: [pagedSummary, fastSummary], page: { hasMore: false, nextCursor: null } }))
      }
      if (url.startsWith("/v1/conversations/cnv_paged")) return fetchPagedThread(url)
      if (url.startsWith("/v1/conversations/cnv_fast")) {
        return Promise.resolve(jsonResponse({ ...fastSummary, turns: [fastTurn], turnsPage: { hasMore: false, nextCursor: null } }))
      }
      if (url.startsWith("/v1/asks/ask_page2/events")) {
        observedAskIds.push("ask_page2")
        return new Promise<Response>(() => { /* stay open */ })
      }
      return Promise.resolve(jsonResponse({}, 404))
    }

    renderChat(fetchImpl)

    // Both page 1 and page 2 turns render, and observer attaches to the page-2 active ask
    await screen.findByText("First turn on page 1")
    await screen.findByText("Latest active turn on page 2")
    await waitFor(() => {
      expect(observedAskIds).toContain("ask_page2")
    })

    // Switch back to paged (triggers slow page 2), then immediately switch to fast -> slow response must NOT overwrite fast
    const nav = screen.getByRole("navigation", { name: "Conversations" })
    fireEvent.click(within(nav).getByRole("button", { name: /Long thread/i }))
    fireEvent.click(within(nav).getByRole("button", { name: /Quick thread/i }))

    await screen.findByText("Fast thread question")
    expect(new URLSearchParams(window.location.search).get("thread")).toBe("cnv_fast")

    // Resolve the stale paged response late -> fast thread must remain displayed
    resolveSlowPage2?.(
      jsonResponse({
        ...pagedSummary,
        turns: [turn2],
        turnsPage: { hasMore: false, nextCursor: null },
      }),
    )

    await waitFor(() => {
      expect(screen.getByText("Fast thread question")).toBeTruthy()
      expect(screen.queryByText("Latest active turn on page 2")).toBeNull()
    })
  })
})
