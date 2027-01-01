import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { assembleCombinedPack } from "../../../../core/application/ask/evidence"
import type { EvidencePageSpan } from "../../../../core/domain/answer/binding"
import { ChatAnswerDraftSchema } from "../../../../core/domain/answer/draft.schema"
import { releaseAnswer } from "../../../../core/domain/answer/release"
import { verifyDraft } from "../../../../core/domain/answer/verifier"
import { TurnSchema } from "../../../../http/routes/conversations-schemas"
import { ChatTurnView } from "../../../../ui/chat/ChatTurnView"
import type { ConversationTurn } from "../../../../ui/chat/types"

const TEXT_SHA = "8".repeat(64)
const QUOTE_TEXT = "Core inflation eased sharply in 2025 due to lower energy costs."

function makeSpan(): EvidencePageSpan {
  return {
    spanId: "spn_cov_ui_1",
    documentId: "doc_01",
    documentVersionId: "dv_01",
    documentTitle: "Macro Review",
    editionPeriod: "2025",
    pageNo: 1,
    spanIndex: 0,
    textSha256: TEXT_SHA,
    normStart: 0,
    normEnd: QUOTE_TEXT.length,
    origStart: 0,
    origEnd: QUOTE_TEXT.length,
    offsetMap: [],
    text: QUOTE_TEXT,
    entitled: true,
    sourceDeleted: false,
    suspect: false,
  }
}

function toUiTurn(answer: ReturnType<typeof releaseAnswer>): ConversationTurn {
  return TurnSchema.parse({
    id: "trn_cov_1",
    conversationId: "cnv_cov_1",
    seq: 1,
    question: "What happened to Core inflation in 2025?",
    state: answer.state === "answered" ? "completed" : answer.state,
    askId: answer.askId,
    jobId: "job_cov_1",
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
    coverage: answer.coverage,
    answer,
  })
}

afterEach(() => {
  cleanup()
})

describe("Review fix 6 UI: ChatTurnView renders reconciled coverage without contradiction and preserves real gaps", () => {
  it("omits contradictory missing-coverage notice when a verified quote supports the requested entity-period and keeps real gaps visible", () => {
    const span = makeSpan()
    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        {
          kind: "quote",
          sentenceId: "s1",
          quote: QUOTE_TEXT,
          spanRef: {
            spanId: span.spanId,
            documentVersionId: span.documentVersionId,
            pageNo: span.pageNo,
            textSha256: span.textSha256,
            normStart: span.normStart,
            normEnd: span.normEnd,
          },
        },
      ],
    })

    // 1. Fully supported by verified quote -> no missing-coverage warning in UI
    const fullRequested = [{ entity: "Core inflation", period: "2025" }]
    const fullPack = assembleCombinedPack({ items: [], requested: fullRequested, includeSuspect: false, pageSpans: [span] })
    const fullVerified = verifyDraft(draft, fullPack, { interpolatedEligible: false })
    const fullReleased = releaseAnswer({
      askId: "ask_cov_1",
      question: "What happened to Core inflation in 2025?",
      coverage: fullPack.coverage,
      verified: fullVerified,
    })

    render(
      <ChatTurnView
        turn={toUiTurn(fullReleased)}
        scopeValid
        canRetry={false}
        stopping={false}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onPickClarification={vi.fn()}
        onOpenSpan={vi.fn()}
        onOpenItem={vi.fn()}
        onOpenExhibit={vi.fn()}
      />,
    )

    expect(screen.getByText(/Core inflation eased sharply in 2025/)).toBeTruthy()
    expect(screen.queryByText(/Missing from selected sources/i)).toBeNull()
    cleanup()

    // 2. Mixed: Core inflation 2025 supported by verified quote, Unemployment 2025 remains a real gap in UI
    const mixedRequested = [
      { entity: "Core inflation", period: "2025" },
      { entity: "Unemployment", period: "2025" },
    ]
    const mixedPack = assembleCombinedPack({ items: [], requested: mixedRequested, includeSuspect: false, pageSpans: [span] })
    const mixedVerified = verifyDraft(draft, mixedPack, { interpolatedEligible: false })
    const mixedReleased = releaseAnswer({
      askId: "ask_cov_2",
      question: "What happened to Core inflation and Unemployment in 2025?",
      coverage: mixedPack.coverage,
      verified: mixedVerified,
    })

    render(
      <ChatTurnView
        turn={toUiTurn(mixedReleased)}
        scopeValid
        canRetry={false}
        stopping={false}
        onStop={vi.fn()}
        onRetry={vi.fn()}
        onPickClarification={vi.fn()}
        onOpenSpan={vi.fn()}
        onOpenItem={vi.fn()}
        onOpenExhibit={vi.fn()}
      />,
    )

    const gapNotice = screen.getByText(/Missing from selected sources/i)
    expect(gapNotice.textContent).toContain("Unemployment 2025")
    expect(gapNotice.textContent).not.toContain("Core inflation 2025")
  })
})
