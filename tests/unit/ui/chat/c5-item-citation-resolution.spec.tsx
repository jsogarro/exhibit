import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { collectTurnCitations } from "../../../../ui/chat/ChatCitations"
import { ChatPageClient } from "../../../../ui/chat/ChatPageClient"
import type {
  BrowseItemsResponse,
  ChatCapabilities,
  ChatItemRef,
  ChatSentence,
  ConversationDetail,
  ConversationSummary,
  ConversationTurn,
  ExhibitCard,
  PinnedSource,
} from "../../../../ui/chat/types"
import type { DocumentSummary } from "../../../../ui/documents/api"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

const DOC_1_ID = "doc_01INFLATION0000000000001"
const DOC_1_VID = "dv_01INFLATION0000000000001"
const DOC_2_ID = "doc_01GROWTH0000000000000002"
const DOC_2_VID = "dv_01GROWTH0000000000000002"

const DOC_1: DocumentSummary = {
  id: DOC_1_ID,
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
  publishedVersionId: DOC_1_VID,
  itemCount: 2,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const DOC_2: DocumentSummary = {
  id: DOC_2_ID,
  sourceId: "src_01",
  locator: "reports/growth-2025.pdf",
  title: "Growth Outlook 2025",
  publisherId: "pub_01",
  publisherName: "Central Bank",
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: "Q4 2025",
  editionPeriod: "2025-12",
  publishedVersionId: DOC_2_VID,
  itemCount: 1,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-21T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const EMPTY_FACETS = {
  kinds: { chart: 0, table: 0 },
  documents: [],
  publishers: [],
  series: [],
  editions: [],
}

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

function makeCapabilities(): ChatCapabilities {
  return {
    ready: true,
    state: "ready",
    reason: "Chat is ready.",
    routeLocality: "local",
    proof: { planVerified: true, writeVerified: true, tableVersion: "2026-12-31.1" },
    disclosure: {
      destinationKind: "local",
      destinationOrigin: "http://127.0.0.1:11434",
      destinationFingerprint: "fp-local-1",
      privacyLevel: "local_only",
      sends: ["question", "bounded_context", "permitted_evidence_text_and_metadata"],
      staysLocal: ["source_pdfs", "page_images", "crops"],
      summary: "Runs locally.",
    },
    limits: {
      billable: false,
      turnLimitMicros: null,
      threadLimitMicros: null,
      estimatedMaxTurnMicros: 0,
      minAttemptMicros: 0,
      remainingWorkspaceMicros: null,
      remainingPrincipalMicros: null,
    },
    caps: { maxModelCalls: 4, maxRetrievalRounds: 2, maxRetries: 1, timeoutMs: 30_000 },
  }
}

function makePinnedSource(overrides: Partial<PinnedSource> = {}): PinnedSource {
  return {
    documentId: DOC_1_ID,
    documentVersionId: DOC_1_VID,
    versionNo: 1,
    title: DOC_1.title,
    locator: DOC_1.locator,
    contentRevision: "rev-1",
    status: "valid",
    ...overrides,
  }
}

function makeExhibit(overrides: Partial<ExhibitCard> = {}): ExhibitCard {
  return {
    itemId: "itm_chart_1",
    itemVersionId: "itv_chart_1",
    documentId: DOC_1_ID,
    documentVersionId: DOC_1_VID,
    kind: "chart",
    title: "Core Inflation Trend",
    caption: "Quarterly YoY %",
    documentTitle: "Inflation Report 2025",
    publisher: "Central Bank",
    editionLabel: "Q4 2025",
    editionPeriod: "2025-12",
    pageNo: 4,
    bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.4 },
    contentRevision: "rev-1",
    cropSha256: null,
    cropUrl: "/v1/items/itm_chart_1/crop?version=itv_chart_1",
    copyPngUrl: "/v1/items/itm_chart_1/export?format=png&view=crop&version=itv_chart_1",
    citationUrl: "/v1/items/itm_chart_1/citation?version=itv_chart_1",
    sourceUrl: "/v1/items/itm_chart_1/source?version=itv_chart_1",
    pageUrl: `/v1/documents/${DOC_1_ID}/versions/${DOC_1_VID}/pages/4`,
    pdfUrl: `/v1/documents/${DOC_1_ID}/versions/${DOC_1_VID}/pdf#page=4`,
    citationText: "Inflation Report 2025, p. 4",
    actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
    ...overrides,
  }
}

function makeThreadDetail(params: {
  readonly id: string
  readonly title: string
  readonly refs: readonly ChatItemRef[]
  readonly question?: string
  readonly exhibits?: readonly ExhibitCard[]
  readonly sources?: readonly PinnedSource[]
}): ConversationDetail {
  const sources = params.sources ?? [makePinnedSource()]
  const exhibits = params.exhibits ?? []
  const turn: ConversationTurn = {
    id: `trn_${params.id}`,
    conversationId: params.id,
    seq: 1,
    question: params.question ?? "What was core CPI in Q4?",
    state: "completed",
    askId: `ask_${params.id}`,
    jobId: `job_${params.id}`,
    retryOfTurnId: null,
    answer: {
      askId: `ask_${params.id}`,
      state: "answered",
      sentences: [
        {
          id: "s1",
          text: "Core CPI rose 2.4% in Q4.",
          refs: [...params.refs],
          estimated: false,
        },
      ],
      withheld: {
        count: 0,
        byReason: { no_evidence: 0, ambiguous_binding: 0, mismatch: 0, source_deleted: 0, ineligible_estimate: 0 },
      },
      coverage: { requested: ["cpi"], found: ["cpi"], missing: [], inaccessible: 0, excludedSuspect: [] },
    },
    coverage: { requested: ["cpi"], found: ["cpi"], missing: [], inaccessible: 0, excludedSuspect: [] },
    exhibits: [...exhibits],
    cost: {
      settledMicros: 0,
      quarantinedMicros: 0,
      turnLimitMicros: null,
      threadLimitMicros: null,
      reconciliationState: "none",
    },
    error: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    startedAt: "2026-12-31T01:00:01.000Z",
    finishedAt: "2026-12-31T01:00:02.000Z",
  }

  return {
    id: params.id,
    title: params.title,
    scopeStatus: sources.every((s) => s.status === "valid") ? "valid" : "stale",
    scopeFingerprint: "scope-fp-1",
    sources: [...sources],
    turnCount: 1,
    totalSettledCostMicros: 0,
    totalQuarantinedMicros: 0,
    activeTurnId: null,
    createdAt: "2026-12-31T01:00:00.000Z",
    updatedAt: "2026-12-31T01:00:02.000Z",
    turns: [turn],
    turnsPage: { hasMore: false, nextCursor: null },
  }
}

function makeBrowseItem(params: {
  readonly itemId: string
  readonly itemVersionId: string
  readonly documentId: string
  readonly documentVersionId: string
}): BrowseItemsResponse["data"][number] {
  return {
    itemId: params.itemId,
    itemVersionId: params.itemVersionId,
    documentId: params.documentId,
    documentVersionId: params.documentVersionId,
    documentTitle: "Inflation Report 2025",
    publisherName: "Central Bank",
    seriesName: null,
    editionLabel: "Q4 2025",
    editionPeriod: "2025-12",
    pageNo: 4,
    ordinal: 1,
    kind: "chart",
    title: "Core Inflation Trend",
    caption: null,
    summary: "Quarterly trend.",
  }
}

function toSummary(detail: ConversationDetail): ConversationSummary {
  return {
    id: detail.id,
    title: detail.title,
    scopeStatus: detail.scopeStatus,
    scopeFingerprint: detail.scopeFingerprint,
    sources: detail.sources,
    turnCount: detail.turnCount,
    totalSettledCostMicros: detail.totalSettledCostMicros,
    totalQuarantinedMicros: detail.totalQuarantinedMicros,
    activeTurnId: detail.activeTurnId,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
  }
}

function createFetchRouter(params: {
  readonly threads: readonly ConversationDetail[]
  readonly onItemsRequest: (url: URL, signal?: AbortSignal | null) => Promise<Response>
}): typeof fetch {
  const byId = new Map(params.threads.map((t) => [t.id, t]))
  const summaries = params.threads.map(toSummary)

  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(requestUrl(input), "http://localhost")
    if (url.pathname === "/v1/chat/capabilities") return Promise.resolve(jsonResponse(makeCapabilities()))
    if (url.pathname === "/v1/library") return Promise.resolve(jsonResponse({ data: [DOC_1, DOC_2] }))
    if (url.pathname === "/v1/conversations") {
      return Promise.resolve(jsonResponse({ data: summaries, page: { nextCursor: null, hasMore: false } }))
    }
    if (url.pathname.startsWith("/v1/conversations/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/conversations/".length))
      const found = byId.get(id)
      return Promise.resolve(found ? jsonResponse(found) : jsonResponse({ code: "not_found", status: 404 }, 404))
    }
    if (url.pathname === "/v1/items") return params.onItemsRequest(url, init?.signal)
    return Promise.resolve(jsonResponse({ code: "not_found", status: 404 }, 404))
  }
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
  window.history.replaceState(null, "", "/chat")
})

describe("C5 item citation resolution", () => {
  it("deduplicates item citation keys by cellId, observationId, or item fallback without undefined labels", () => {
    const sentences: readonly ChatSentence[] = [
      {
        id: "s1",
        text: "Value A and B.",
        refs: [
          { documentVersionId: DOC_1_VID, itemVersionId: "itv_1", cellId: "itv_1.r1c1" },
          { documentVersionId: DOC_1_VID, itemVersionId: "itv_1", cellId: "itv_1.r1c1" },
          { documentVersionId: DOC_1_VID, itemVersionId: "itv_1", observationId: "obs_2" },
          { documentVersionId: DOC_1_VID, itemVersionId: "itv_1" },
        ],
        estimated: false,
      },
    ]

    const indexed = collectTurnCitations(sentences)
    expect(indexed.all.map((c) => c.key)).toEqual([
      "item:itv_1:itv_1.r1c1",
      "item:itv_1:obs_2",
      "item:itv_1:item",
    ])
    for (const citation of indexed.all) {
      expect(citation.label).not.toContain("undefined")
      expect(citation.label).toContain("itv_1")
    }
  })

  it("opens exact itemId from matching exhibit with zero /v1/items requests", async () => {
    const thread = makeThreadDetail({
      id: "cnv_exhibit",
      title: "Exhibit match thread",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_chart_1", cellId: "itv_chart_1.r1c1" }],
      exhibits: [makeExhibit()],
    })
    const itemRequests: string[] = []
    const fetchImpl = createFetchRouter({
      threads: [thread],
      onItemsRequest: (url) => {
        itemRequests.push(url.toString())
        return Promise.resolve(
          jsonResponse({ data: [], page: { nextCursor: null, hasMore: false }, facets: EMPTY_FACETS, meta: { requestId: "r1" } }),
        )
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_exhibit")
    renderChat(fetchImpl)

    const chip = await screen.findByTestId("chat-citation-chip")
    fireEvent.click(chip)

    const params = new URLSearchParams(window.location.search)
    expect(params.get("item")).toBe("itm_chart_1")
    expect(params.get("version")).toBe("itv_chart_1")
    expect(params.get("v")).toBe("page")
    expect(itemRequests).toEqual([])
  })

  it("resolves exact itemId on demand across paginated pinned /v1/items responses", async () => {
    const thread = makeThreadDetail({
      id: "cnv_paged",
      title: "Paged lookup thread",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_page2", observationId: "obs_9" }],
    })
    const itemQueries: string[] = []
    const fetchImpl = createFetchRouter({
      threads: [thread],
      onItemsRequest: (url) => {
        itemQueries.push(`${url.pathname}${url.search}`)
        if (url.searchParams.get("cursor") === "cur_2") {
          return Promise.resolve(
            jsonResponse({
              data: [
                makeBrowseItem({
                  itemId: "itm_exact_page2",
                  itemVersionId: "itv_page2",
                  documentId: DOC_1_ID,
                  documentVersionId: DOC_1_VID,
                }),
              ],
              page: { nextCursor: null, hasMore: false },
              facets: EMPTY_FACETS,
              meta: { requestId: "r2" },
            }),
          )
        }
        return Promise.resolve(
          jsonResponse({
            data: [
              makeBrowseItem({
                itemId: "itm_wrong_doc_ver",
                itemVersionId: "itv_page2",
                documentId: DOC_1_ID,
                documentVersionId: "dv_OTHER_EDITION",
              }),
            ],
            page: { nextCursor: "cur_2", hasMore: true },
            facets: EMPTY_FACETS,
            meta: { requestId: "r1" },
          }),
        )
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_paged")
    renderChat(fetchImpl)

    const chip = await screen.findByTestId("chat-citation-chip")
    fireEvent.click(chip)

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search)
      expect(params.get("item")).toBe("itm_exact_page2")
    })
    const params = new URLSearchParams(window.location.search)
    expect(params.get("version")).toBe("itv_page2")
    expect(params.get("v")).toBe("page")
    expect(itemQueries).toEqual([
      `/v1/items?documentId=${DOC_1_ID}&limit=100`,
      `/v1/items?documentId=${DOC_1_ID}&limit=100&cursor=cur_2`,
    ])
  })

  it("fails closed with a safe message when pinned source is invalid", async () => {
    const staleThread = makeThreadDetail({
      id: "cnv_stale",
      title: "Stale pinned thread",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_stale_1" }],
      sources: [makePinnedSource({ status: "superseded" })],
    })
    const itemQueries: string[] = []
    const fetchImpl = createFetchRouter({
      threads: [staleThread],
      onItemsRequest: (url) => {
        itemQueries.push(`${url.pathname}${url.search}`)
        return Promise.resolve(
          jsonResponse({ data: [], page: { nextCursor: null, hasMore: false }, facets: EMPTY_FACETS, meta: { requestId: "r1" } }),
        )
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_stale")
    renderChat(fetchImpl)

    fireEvent.click(await screen.findByTestId("chat-citation-chip"))
    expect((await screen.findByTestId("toast-card")).textContent).toContain(
      "This cited figure is unavailable in the pinned PDF editions.",
    )
    expect(new URLSearchParams(window.location.search).get("item")).toBeNull()
    expect(itemQueries).toEqual([])
  })

  it("fails closed with a safe message when matching exhibit is in trash", async () => {
    const trashedExhibitThread = makeThreadDetail({
      id: "cnv_trashed_exhibit",
      title: "Trashed exhibit thread",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_trashed" }],
      exhibits: [
        makeExhibit({
          itemId: "itm_trashed",
          itemVersionId: "itv_trashed",
          inTrash: true,
          actions: { canOpenSource: false, canCopyImage: false, canDownloadCrop: false, canOpenPdf: false },
        }),
      ],
    })
    const itemQueries: string[] = []
    const fetchImpl = createFetchRouter({
      threads: [trashedExhibitThread],
      onItemsRequest: (url) => {
        itemQueries.push(`${url.pathname}${url.search}`)
        return Promise.resolve(
          jsonResponse({ data: [], page: { nextCursor: null, hasMore: false }, facets: EMPTY_FACETS, meta: { requestId: "r1" } }),
        )
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_trashed_exhibit")
    renderChat(fetchImpl)

    fireEvent.click(await screen.findByTestId("chat-citation-chip"))
    expect((await screen.findByTestId("toast-card")).textContent).toContain(
      "This cited figure is unavailable in the pinned PDF editions.",
    )
    expect(new URLSearchParams(window.location.search).get("item")).toBeNull()
    expect(itemQueries).toEqual([])
  })

  it("fails closed with a safe message when version is absent from pinned /v1/items", async () => {
    const missingItemThread = makeThreadDetail({
      id: "cnv_missing",
      title: "Missing item thread",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_not_present" }],
    })
    const itemQueries: string[] = []
    const fetchImpl = createFetchRouter({
      threads: [missingItemThread],
      onItemsRequest: (url) => {
        itemQueries.push(`${url.pathname}${url.search}`)
        return Promise.resolve(
          jsonResponse({
            data: [
              makeBrowseItem({
                itemId: "itm_different",
                itemVersionId: "itv_different",
                documentId: DOC_1_ID,
                documentVersionId: DOC_1_VID,
              }),
            ],
            page: { nextCursor: null, hasMore: false },
            facets: EMPTY_FACETS,
            meta: { requestId: "r1" },
          }),
        )
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_missing")
    renderChat(fetchImpl)

    fireEvent.click(await screen.findByTestId("chat-citation-chip"))
    await waitFor(() => {
      expect(itemQueries).toEqual([`/v1/items?documentId=${DOC_1_ID}&limit=100`])
    })
    expect((await screen.findByTestId("toast-card")).textContent).toContain(
      "This cited figure is unavailable in the pinned PDF editions.",
    )
    expect(new URLSearchParams(window.location.search).get("item")).toBeNull()
  })

  it("aborts and ignores late resolution when switching threads before /v1/items returns", async () => {
    const threadA = makeThreadDetail({
      id: "cnv_a",
      title: "Thread Alpha",
      question: "Question on Alpha?",
      refs: [{ documentVersionId: DOC_1_VID, itemVersionId: "itv_slow" }],
    })
    const threadB = makeThreadDetail({
      id: "cnv_b",
      title: "Thread Beta",
      question: "Question on Beta?",
      refs: [],
      sources: [makePinnedSource({ documentId: DOC_2_ID, documentVersionId: DOC_2_VID, title: DOC_2.title })],
    })

    const pending: {
      releaseItems: ((res: Response) => void) | null
      observedSignal: AbortSignal | null
    } = {
      releaseItems: null,
      observedSignal: null,
    }

    const fetchImpl = createFetchRouter({
      threads: [threadA, threadB],
      onItemsRequest: (_url, signal) => {
        pending.observedSignal = signal ?? null
        return new Promise<Response>((resolve) => {
          pending.releaseItems = resolve
        })
      },
    })

    window.history.replaceState(null, "", "/chat?thread=cnv_a")
    renderChat(fetchImpl)

    fireEvent.click(await screen.findByTestId("chat-citation-chip"))
    await waitFor(() => {
      expect(pending.releaseItems).not.toBeNull()
    })

    fireEvent.click(screen.getByRole("button", { name: /^Thread Beta/i }))
    expect(await screen.findByText("Question on Beta?")).toBeTruthy()
    expect(pending.observedSignal?.aborted).toBe(true)

    pending.releaseItems?.(
      jsonResponse({
        data: [
          makeBrowseItem({
            itemId: "itm_slow_late",
            itemVersionId: "itv_slow",
            documentId: DOC_1_ID,
            documentVersionId: DOC_1_VID,
          }),
        ],
        page: { nextCursor: null, hasMore: false },
        facets: EMPTY_FACETS,
        meta: { requestId: "r-late" },
      }),
    )

    await waitFor(() => {
      expect(screen.queryByTestId("toast-card")).toBeNull()
    })
    expect(new URLSearchParams(window.location.search).get("item")).toBeNull()
  })
})
