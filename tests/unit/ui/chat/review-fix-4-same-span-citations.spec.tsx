import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { collectTurnCitations } from "../../../../ui/chat/ChatCitations"
import { ChatPageViewer } from "../../../../ui/chat/ChatPageViewer"
import { ChatTurnView } from "../../../../ui/chat/ChatTurnView"
import type { ChatSentence, ConversationTurn, DocumentVersionPage, ReleasedSpanRef } from "../../../../ui/chat/types"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"

const DIGEST_A = "a".repeat(64)
const DIGEST_B = "b".repeat(64)

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function makeSpanRef(overrides: Partial<ReleasedSpanRef> = {}): ReleasedSpanRef {
  return {
    spanId: "spn_shared_01",
    documentId: "doc_01",
    documentVersionId: "dv_01",
    documentTitle: "Inflation Report 2025",
    editionPeriod: "2025-12",
    pageNo: 1,
    textSha256: DIGEST_A,
    normStart: 0,
    normEnd: 32,
    origStart: 0,
    origEnd: 32,
    quote: "First inflation quote on page 1.",
    highlight: {
      status: "mapped",
      boxes: [{ x: 0.1, y: 0.12, w: 0.4, h: 0.04 }],
      pageWidthPt: 612,
      pageHeightPt: 792,
      rotation: 0,
    },
    ...overrides,
  }
}

function makePageResponse(span: ReleasedSpanRef): DocumentVersionPage {
  return {
    documentId: span.documentId,
    documentVersionId: span.documentVersionId,
    documentTitle: span.documentTitle,
    publisher: "Central Bank",
    editionLabel: "Q4 2025",
    editionPeriod: "2025-12",
    pageNo: span.pageNo,
    pageCount: 3,
    widthPt: 612,
    heightPt: 792,
    rotation: 0,
    pageStatus: "ok",
    hasText: true,
    textSha256: span.textSha256,
    pageAssetId: "ast_page_1",
    pageImageUrl: `/v1/documents/${span.documentId}/versions/${span.documentVersionId}/pages/${String(span.pageNo)}/image`,
    pdfUrl: `/v1/documents/${span.documentId}/versions/${span.documentVersionId}/pdf#page=${String(span.pageNo)}`,
    snippet: span.quote,
    highlight: span.highlight ?? null,
  }
}

afterEach(() => {
  cleanup()
})

describe("Review fix 4: distinct same-span quote identities in citations and page viewer", () => {
  it("assigns distinct chips for different offsets or digests in the same span and deduplicates exact matches", () => {
    const quote1 = makeSpanRef({ normStart: 0, normEnd: 32, quote: "First inflation quote on page 1." })
    const quote2 = makeSpanRef({
      normStart: 74,
      normEnd: 112,
      origStart: 74,
      origEnd: 112,
      quote: "Second inflation quote later in span.",
      highlight: {
        status: "mapped",
        boxes: [{ x: 0.1, y: 0.72, w: 0.45, h: 0.04 }],
        pageWidthPt: 612,
        pageHeightPt: 792,
        rotation: 0,
      },
    })
    const quote1Repeat = makeSpanRef({ normStart: 0, normEnd: 32, quote: "First inflation quote on page 1." })
    const quoteDiffDigest = makeSpanRef({ normStart: 0, normEnd: 32, textSha256: DIGEST_B, quote: "First inflation quote on page 1." })

    const sentences: readonly ChatSentence[] = [
      { id: "s1", text: quote1.quote, refs: [], spanRefs: [quote1, quote1Repeat], estimated: false },
      { id: "s2", text: quote2.quote, refs: [], spanRefs: [quote2], estimated: false },
      { id: "s3", text: "Repeat of first quote.", refs: [], spanRefs: [quote1Repeat], estimated: false },
      { id: "s4", text: "Different digest same offsets.", refs: [], spanRefs: [quoteDiffDigest], estimated: false },
    ]

    const index = collectTurnCitations(sentences)
    expect(index.all).toHaveLength(3)
    expect(index.all[0]?.index).toBe(1)
    expect(index.all[1]?.index).toBe(2)
    expect(index.all[2]?.index).toBe(3)
    expect(index.bySentence.get("s1")?.map((c) => c.index)).toEqual([1])
    expect(index.bySentence.get("s2")?.map((c) => c.index)).toEqual([2])
    expect(index.bySentence.get("s3")?.map((c) => c.index)).toEqual([1])
    expect(index.bySentence.get("s4")?.map((c) => c.index)).toEqual([3])

    const opened: ReleasedSpanRef[] = []
    const turn: ConversationTurn = {
      id: "trn_01",
      conversationId: "cnv_01",
      seq: 1,
      question: "Compare both quotes",
      state: "completed",
      askId: "ask_01",
      jobId: "job_01",
      retryOfTurnId: null,
      createdAt: "2027-01-01T12:00:00.000Z",
      startedAt: "2027-01-01T12:00:01.000Z",
      finishedAt: "2027-01-01T12:00:02.000Z",
      error: null,
      cost: {
        turnLimitMicros: 100_000,
        threadLimitMicros: 200_000,
        settledMicros: 1_000,
        quarantinedMicros: 0,
        reconciliationState: "none",
      },
      exhibits: [],
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
      answer: {
        askId: "ask_01",
        state: "answered",
        sentences: sentences.slice(0, 2),
        withheld: {
          count: 0,
          byReason: {
            no_evidence: 0,
            ambiguous_binding: 0,
            mismatch: 0,
            source_deleted: 0,
            ineligible_estimate: 0,
          },
        },
        coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
      },
    }

    render(
      <ChatTurnView
        turn={turn}
        scopeValid
        canRetry={false}
        stopping={false}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onPickClarification={vi.fn()}
        onOpenSpan={(span) => {
          opened.push(span)
        }}
        onOpenItem={vi.fn()}
        onOpenExhibit={vi.fn()}
      />,
    )

    const chips = screen.getAllByTestId("chat-citation-chip")
    expect(chips.map((el) => el.getAttribute("data-citation-index"))).toEqual(["1", "2"])
    fireEvent.click(chips[0])
    fireEvent.click(chips[1])
    expect(opened.map((s) => [s.normStart, s.normEnd, s.quote])).toEqual([
      [0, 32, quote1.quote],
      [74, 112, quote2.quote],
    ])
  })

  it("drops stale page/highlight state immediately on same-span offset switch and ignores out-of-order stale responses", async () => {
    const quote1 = makeSpanRef({ normStart: 0, normEnd: 32, quote: "First inflation quote on page 1." })
    const quote2 = makeSpanRef({
      normStart: 74,
      normEnd: 112,
      origStart: 74,
      origEnd: 112,
      quote: "Second inflation quote later in span.",
      highlight: {
        status: "mapped",
        boxes: [{ x: 0.1, y: 0.72, w: 0.45, h: 0.04 }],
        pageWidthPt: 612,
        pageHeightPt: 792,
        rotation: 0,
      },
    })
    const quote3 = makeSpanRef({
      normStart: 130,
      normEnd: 168,
      origStart: 130,
      origEnd: 168,
      quote: "Third inflation quote at end of span.",
      highlight: {
        status: "mapped",
        boxes: [{ x: 0.1, y: 0.88, w: 0.4, h: 0.04 }],
        pageWidthPt: 612,
        pageHeightPt: 792,
        rotation: 0,
      },
    })

    const requestedUrls: string[] = []
    const resolvers = new Map<string, (resp: Response) => void>()
    const client = createApiClient({
      fetchImpl: (input) => {
        const url = extractUrl(input)
        requestedUrls.push(url)
        return new Promise<Response>((resolve) => {
          resolvers.set(url, resolve)
        })
      },
    })

    const { rerender } = render(
      <DialogStackProvider>
        <ChatPageViewer span={quote1} client={client} onClose={vi.fn()} />
      </DialogStackProvider>,
    )

    expect(requestedUrls).toHaveLength(1)
    expect(requestedUrls[0]).toContain("normStart=0")
    expect(requestedUrls[0]).toContain("normEnd=32")
    resolvers.get(requestedUrls[0])?.(
      new Response(JSON.stringify(makePageResponse(quote1)), { status: 200, headers: { "content-type": "application/json" } }),
    )

    await waitFor(() => {
      expect(screen.getByText(/First inflation quote on page 1\./)).toBeTruthy()
    })
    const box1 = screen.getByTestId("chat-highlight-box")
    expect(box1.style.getPropertyValue("--y")).toBe("12%")

    // Switch to quote2 in the SAME spanId while quote2 request is still in-flight: stale quote1 MUST vanish immediately
    rerender(
      <DialogStackProvider>
        <ChatPageViewer span={quote2} client={client} onClose={vi.fn()} />
      </DialogStackProvider>,
    )
    expect(screen.queryByText(/First inflation quote on page 1\./)).toBeNull()
    expect(screen.queryByTestId("chat-highlight-box")).toBeNull()
    expect(screen.getByRole("status")).toBeTruthy()
    expect(requestedUrls).toHaveLength(2)
    expect(requestedUrls[1]).toContain("normStart=74")
    expect(requestedUrls[1]).toContain("normEnd=112")
    const quote2Url = requestedUrls[1]

    // Switch to quote3 BEFORE quote2 resolves, then resolve quote2 stale response first and quote3 second
    rerender(
      <DialogStackProvider>
        <ChatPageViewer span={quote3} client={client} onClose={vi.fn()} />
      </DialogStackProvider>,
    )
    expect(requestedUrls).toHaveLength(3)
    expect(requestedUrls[2]).toContain("normStart=130")
    expect(requestedUrls[2]).toContain("normEnd=168")

    resolvers.get(quote2Url)?.(
      new Response(JSON.stringify(makePageResponse(quote2)), { status: 200, headers: { "content-type": "application/json" } }),
    )
    resolvers.get(requestedUrls[2])?.(
      new Response(JSON.stringify(makePageResponse(quote3)), { status: 200, headers: { "content-type": "application/json" } }),
    )

    await waitFor(() => {
      expect(screen.getByText(/Third inflation quote at end of span\./)).toBeTruthy()
    })
    expect(screen.queryByText(/Second inflation quote later in span\./)).toBeNull()
    const box3 = screen.getByTestId("chat-highlight-box")
    expect(box3.style.getPropertyValue("--y")).toBe("88%")
  })
})
