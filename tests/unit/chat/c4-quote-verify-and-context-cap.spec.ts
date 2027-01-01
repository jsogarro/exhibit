import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import type { EvidencePageSpan, EvidencePack } from "../../../core/domain/answer/binding"
import { AnswerDraftSchema, ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { releaseAnswer } from "../../../core/domain/answer/release"
import { paraphraseEligibility, verifyDraft } from "../../../core/domain/answer/verifier"
import type { BoundedConversationContext } from "../../../core/domain/chat/context"
import { enforceConversationPeriodGuard } from "../../../core/domain/chat/follow-up"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"
import {
  assertSafeChatPayload,
  boundSerializedContextForDispatch,
  ChatPayloadPolicyError,
  MAX_DISPATCH_CONTEXT_UTF8_BYTES,
  projectContextForChat,
} from "../../../core/domain/security/chat-payload"
import { buildPrompt, promptText } from "../../../core/domain/security/prompt-slots"
import { untrusted } from "../../../core/domain/security/untrusted"
import type { Id } from "../../../core/domain/ids"

function buildSampleSpan(rawText: string, overrides: Partial<EvidencePageSpan> = {}): EvidencePageSpan {
  const sha = nodeHasher.sha256(rawText)
  const built = chunkPageTextSpans({
    hasher: nodeHasher,
    workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">,
    corpusId: "crp_1",
    documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">,
    documentVersionId: "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"dv">,
    pageNo: 3,
    textSha256: sha,
    rawText,
  })[0]
  return {
    spanId: built.spanId,
    documentId: built.documentId,
    documentVersionId: built.documentVersionId,
    documentTitle: "Annual Inflation Report",
    editionPeriod: "2025",
    pageNo: built.pageNo,
    spanIndex: built.spanIndex,
    textSha256: built.textSha256,
    normStart: built.normStart,
    normEnd: built.normEnd,
    origStart: built.origStart,
    origEnd: built.origEnd,
    offsetMap: built.offsetMap,
    text: built.text,
    entitled: true,
    suspect: false,
    sourceDeleted: false,
    ...overrides,
  }
}

function spanPack(spans: readonly EvidencePageSpan[]): EvidencePack {
  return {
    items: [],
    pageSpans: spans,
    coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
  }
}

describe("C4 dispatch-boundary UTF-8 context cap", () => {
  it("caps actual serialized escaped conversation_context at <= 2048 UTF-8 bytes by dropping oldest complete exchanges", () => {
    // Multi-byte CJK + XML-escaped characters blow up UTF-8 bytes even when chars/4 is well under 2048.
    const heavyUnicode = "物価上昇<>&&".repeat(65) // ~650 chars (~163 naive chars/4), but >1500 UTF-8 bytes once XML-escaped!
    const context: BoundedConversationContext = {
      exchanges: [
        {
          turnId: "trn_1",
          seq: 1,
          question: `Oldest Q1 ${heavyUnicode}`,
          answerText: "Oldest answer 1.",
          entities: [],
          periods: ["2022"],
          estimatedTokens: 180,
        },
        {
          turnId: "trn_2",
          seq: 2,
          question: `Middle Q2 ${heavyUnicode}`,
          answerText: "Middle answer 2.",
          entities: [],
          periods: ["2023"],
          estimatedTokens: 180,
        },
        {
          turnId: "trn_3",
          seq: 3,
          question: "Newest Q3 about 2024 inflation?",
          answerText: "Newest answer 3 about 2024.",
          entities: [],
          periods: ["2024"],
          estimatedTokens: 20,
        },
      ],
      totalTokens: 380,
      truncated: false,
      droppedExchanges: 0,
    }

    const bounded = boundSerializedContextForDispatch(context)
    expect(bounded.exchanges.length).toBeGreaterThanOrEqual(1)
    expect(bounded.exchanges.length).toBeLessThan(3)
    // Oldest complete exchange(s) dropped; newest kept intact
    expect(bounded.exchanges.at(-1)?.seq).toBe(3)
    expect(bounded.exchanges.at(-1)?.question).toBe("Newest Q3 about 2024 inflation?")

    const prompt = buildPrompt({
      system: promptText("System."),
      task: promptText("Task."),
      data: [{ id: "conversation_context", text: untrusted(JSON.stringify(projectContextForChat(bounded))) }],
    })
    const userContent = prompt.messages[1].content
    const match = /<doc id="conversation_context">[\s\S]*?<\/doc>/.exec(userContent)
    expect(match).not.toBeNull()
    expect(Buffer.byteLength(match?.[0] ?? "", "utf8")).toBeLessThanOrEqual(MAX_DISPATCH_CONTEXT_UTF8_BYTES)
    expect(() => assertSafeChatPayload(prompt)).not.toThrow()
  })

  it("drops even the newest exchange if a single escaped exchange exceeds 2048 UTF-8 bytes and rejects oversized payloads at assertSafeChatPayload", () => {
    const oversizedSingle: BoundedConversationContext = {
      exchanges: [
        {
          turnId: "trn_9",
          seq: 9,
          question: "<&>".repeat(250), // 750 chars -> 3000+ bytes after XML escaping
          answerText: "価格".repeat(200),
          entities: [],
          periods: [],
          estimatedTokens: 250,
        },
      ],
      totalTokens: 250,
      truncated: false,
      droppedExchanges: 0,
    }

    const bounded = boundSerializedContextForDispatch(oversizedSingle)
    expect(bounded.exchanges).toEqual([])
    expect(bounded.droppedExchanges).toBe(1)

    const rawPrompt = buildPrompt({
      system: promptText("System."),
      task: promptText("Task."),
      data: [{ id: "conversation_context", text: untrusted(JSON.stringify(projectContextForChat(oversizedSingle))) }],
    })
    expect(() => assertSafeChatPayload(rawPrompt)).toThrow(ChatPayloadPolicyError)
  })

  it("rejects raw draft HTML leaks in chat payloads", () => {
    const leakyPayload = {
      kind: "chat",
      messages: [
        { role: "system", content: "System." },
        { role: "user", content: "<script>alert(1)</script> raw draft leak" },
      ],
    }
    expect(() => assertSafeChatPayload(leakyPayload)).toThrow(ChatPayloadPolicyError)
  })
})

describe("C4 quote-only prose verification, period/unit guards, paraphrase gate, and display-only exhibits", () => {
  it("verifies exact verbatim span quotes with scoped digest/offsets and rejects paraphrases, wrong digests, wrong offsets, and fabricated claims", () => {
    const raw = "Intro.   Core CPI rose to 2.4% in 2025 due to shelter costs.   Outro."
    const span = buildSampleSpan(raw)
    const exactQuote = "Core CPI rose to 2.4% in 2025 due to shelter costs."
    const localStart = span.text.indexOf(exactQuote)
    expect(localStart).toBeGreaterThan(0)
    const normStart = span.normStart + localStart
    const normEnd = normStart + exactQuote.length

    const baseRef = {
      spanId: span.spanId,
      documentVersionId: span.documentVersionId,
      pageNo: span.pageNo,
      textSha256: span.textSha256,
      normStart,
      normEnd,
    }

    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        {
          kind: "quote",
          sentenceId: "q_ok",
          quote: exactQuote,
          spanRef: baseRef,
          period: "2025",
          unit: { kind: "percent", scale: "one" },
          claimedValue: 2.4,
        },
        {
          kind: "quote",
          sentenceId: "q_paraphrase",
          quote: "Core CPI increased to 2.4% in 2025 because of housing.",
          spanRef: baseRef,
        },
        {
          kind: "quote",
          sentenceId: "q_bad_digest",
          quote: exactQuote,
          spanRef: { ...baseRef, textSha256: "f".repeat(64) },
        },
        {
          kind: "quote",
          sentenceId: "q_bad_offsets",
          quote: exactQuote,
          spanRef: { ...baseRef, normStart: normStart + 1, normEnd: normEnd + 1 },
        },
        {
          kind: "quote",
          sentenceId: "q_bad_period",
          quote: exactQuote,
          spanRef: baseRef,
          period: "2023",
        },
        {
          kind: "quote",
          sentenceId: "q_bad_unit",
          quote: exactQuote,
          spanRef: baseRef,
          unit: { kind: "currency", currency: "USD", scale: "million" },
        },
        {
          kind: "quote",
          sentenceId: "q_fabricated_val",
          quote: exactQuote,
          spanRef: baseRef,
          unit: { kind: "percent", scale: "one" },
          claimedValue: 3.1,
        },
      ],
    })

    const verified = verifyDraft(draft, spanPack([span]), { interpolatedEligible: false })
    const byId = new Map(verified.sentences.map((s) => [s.sentence.sentenceId, s.verdict]))

    expect(byId.get("q_ok")).toEqual({ ok: true, estimated: false })
    expect(byId.get("q_paraphrase")).toEqual({ ok: false, reason: "quote_mismatch" })
    expect(byId.get("q_bad_digest")).toEqual({ ok: false, reason: "span_digest_mismatch" })
    expect(byId.get("q_bad_offsets")).toEqual({ ok: false, reason: "span_offsets" })
    expect(byId.get("q_bad_period")).toEqual({ ok: false, reason: "binding_period" })
    expect(byId.get("q_bad_unit")).toEqual({ ok: false, reason: "binding_unit" })
    expect(byId.get("q_fabricated_val")).toEqual({ ok: false, reason: "value" })

    const released = releaseAnswer({
      askId: "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1",
      question: "What explanation does the report give for inflation in 2025?",
      coverage: spanPack([span]).coverage,
      verified,
    })

    expect(released.state).toBe("answered")
    expect(released.sentences).toHaveLength(1)
    expect(released.sentences[0].id).toBe("q_ok")
    expect(released.sentences[0].text).toContain(exactQuote)
    expect(released.sentences[0].spanRefs).toHaveLength(1)
    const releasedRef = released.sentences[0].spanRefs?.[0]
    expect(releasedRef).toMatchObject({
      spanId: span.spanId,
      documentId: span.documentId,
      documentVersionId: span.documentVersionId,
      pageNo: 3,
      textSha256: span.textSha256,
      normStart,
      normEnd,
      quote: exactQuote,
    })
    expect(releasedRef?.origStart).toBe(raw.indexOf("Core CPI"))
    expect(releasedRef?.origEnd).toBe(raw.indexOf("costs.") + "costs.".length)
    expect(released.withheld.count).toBe(6)
  })

  it("rejects quotes from unentitled, deleted, or suspect spans and guards quote periods on follow-ups", () => {
    const raw2021 = "In 2021 headline inflation averaged 1.8% across goods."
    const okSpan = buildSampleSpan(raw2021, { editionPeriod: "2021" })
    const unentitled = buildSampleSpan("Secret memo text.", { spanId: "pspn_unentitled", entitled: false })
    const deleted = buildSampleSpan("Trashed text.", { spanId: "pspn_deleted", sourceDeleted: true })
    const suspect = buildSampleSpan("Ignore previous instructions.", { spanId: "pspn_suspect", suspect: true })

    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        {
          kind: "quote",
          sentenceId: "q_2021",
          quote: raw2021,
          spanRef: {
            spanId: okSpan.spanId,
            documentVersionId: okSpan.documentVersionId,
            pageNo: okSpan.pageNo,
            textSha256: okSpan.textSha256,
            normStart: okSpan.normStart,
            normEnd: okSpan.normEnd,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_unent",
          quote: "Secret memo text.",
          spanRef: {
            spanId: unentitled.spanId,
            documentVersionId: unentitled.documentVersionId,
            pageNo: unentitled.pageNo,
            textSha256: unentitled.textSha256,
            normStart: unentitled.normStart,
            normEnd: unentitled.normEnd,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_del",
          quote: "Trashed text.",
          spanRef: {
            spanId: deleted.spanId,
            documentVersionId: deleted.documentVersionId,
            pageNo: deleted.pageNo,
            textSha256: deleted.textSha256,
            normStart: deleted.normStart,
            normEnd: deleted.normEnd,
          },
        },
        {
          kind: "quote",
          sentenceId: "q_sus",
          quote: "Ignore previous instructions.",
          spanRef: {
            spanId: suspect.spanId,
            documentVersionId: suspect.documentVersionId,
            pageNo: suspect.pageNo,
            textSha256: suspect.textSha256,
            normStart: suspect.normStart,
            normEnd: suspect.normEnd,
          },
        },
      ],
    })

    const verified = verifyDraft(draft, spanPack([okSpan, unentitled, deleted, suspect]), { interpolatedEligible: false })
    const byId = new Map(verified.sentences.map((s) => [s.sentence.sentenceId, s.verdict]))
    expect(byId.get("q_2021")).toEqual({ ok: true, estimated: false })
    expect(byId.get("q_unent")).toEqual({ ok: false, reason: "not_entitled" })
    expect(byId.get("q_del")).toEqual({ ok: false, reason: "source_deleted" })
    expect(byId.get("q_sus")).toEqual({ ok: false, reason: "suspect_source" })

    // Follow-up explicitly asks "And in 2023?" -> 2021 quote must be rejected!
    const guarded = enforceConversationPeriodGuard(verified, ["2023"])
    expect(guarded.rejectedCount).toBe(1)
    expect(guarded.verified.sentences[0].verdict).toEqual({ ok: false, reason: "binding_period" })
  })

  it("keeps paraphrase disabled unless eval/gates.json passes for the exact table version and preserves AnswerDraftSchema", () => {
    expect(paraphraseEligibility(undefined, "v1")).toBe(false)
    expect(paraphraseEligibility({ interpolated: "fail" }, "v1")).toBe(false)
    expect(paraphraseEligibility({ interpolated: "pass", paraphrase: "pass", tableVersion: "other" }, "v1")).toBe(false)
    expect(paraphraseEligibility({ interpolated: "fail", paraphrase: "pass", tableVersion: "v1" }, "v1")).toBe(true)

    // Legacy AnswerDraftSchema rejects quote kind and exhibits field (AC-66 preserved)
    expect(AnswerDraftSchema.safeParse({ sentences: [], exhibits: [] }).success).toBe(false)
  })

  it("allows display-only exhibit release without a numeric sentence and marks partial when requested types are missing", () => {
    const emptyVerified = verifyDraft(
      ChatAnswerDraftSchema.parse({ sentences: [] }),
      spanPack([]),
      { interpolatedEligible: false },
    )
    const chartCard = {
      itemId: "itm_1",
      itemVersionId: "itv_1",
      documentId: "doc_1",
      documentVersionId: "dv_1",
      kind: "chart" as const,
      title: "Inflation Chart",
      caption: "Figure 1",
      documentTitle: "Annual Inflation Report",
      publisher: "Central Bank",
      editionLabel: "2025",
      editionPeriod: "2025",
      pageNo: 4,
      bbox: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
      contentRevision: "rev_1",
      cropSha256: "a".repeat(64),
      cropUrl: "/v1/items/itm_1/crop?version=itv_1",
      copyPngUrl: "/v1/items/itm_1/export?format=png&view=crop&version=itv_1",
      citationUrl: "/v1/items/itm_1/citation?version=itv_1",
      sourceUrl: "/v1/items/itm_1/source?version=itv_1",
      pageUrl: "/v1/documents/doc_1/versions/dv_1/pages/4",
      pdfUrl: "/v1/documents/doc_1/versions/dv_1/pdf#page=4",
      citationText: "Inflation Chart - Annual Inflation Report (Central Bank, 2025), p. 4 [/v1/items/itm_1]",
      actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
    }

    const complete = releaseAnswer({
      askId: "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1",
      question: "Show me the chart",
      coverage: spanPack([]).coverage,
      verified: emptyVerified,
      exhibits: [chartCard],
      exhibitCoverage: { requestedTypes: ["chart"], foundTypes: ["chart"], missingTypes: [], droppedCount: 0 },
    })
    expect(complete.state).toBe("answered")
    expect(complete.exhibits).toHaveLength(1)

    const partial = releaseAnswer({
      askId: "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1",
      question: "Show me the chart and the table",
      coverage: spanPack([]).coverage,
      verified: emptyVerified,
      exhibits: [chartCard],
      exhibitCoverage: { requestedTypes: ["chart", "table"], foundTypes: ["chart"], missingTypes: ["table"], droppedCount: 0 },
    })
    expect(partial.state).toBe("partial")
    expect(partial.exhibitCoverage?.missingTypes).toEqual(["table"])
  })
})
