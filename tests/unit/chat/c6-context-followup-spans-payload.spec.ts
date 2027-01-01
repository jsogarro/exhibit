import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import type { EvidenceItem, EvidencePageSpan } from "../../../core/domain/answer/binding"
import { verifyDraft, type VerifiedDraft } from "../../../core/domain/answer/verifier"
import {
  emptyConversationContext,
  estimateContextTokens,
  selectBoundedExchanges,
  type PriorExchangeInput,
} from "../../../core/domain/chat/context"
import {
  detectScopeAmbiguity,
  enforceConversationPeriodGuard,
  extractPeriodsFromText,
  isFollowUpQuestion,
  periodMatchesExplicit,
  resolveFollowUpRetrievalQuery,
  validatePlannedNextQuery,
  validatePlannedRequests,
} from "../../../core/domain/chat/follow-up"
import { formatControlledClarificationPrompt } from "../../../core/domain/chat/follow-up-guards"
import type { Id } from "../../../core/domain/ids"
import {
  chunkPageTextSpans,
  classifyPageTextState,
  mapNormalizedRangeToOriginal,
  normalizePageTextWithMap,
  sliceOffsetMap,
} from "../../../core/domain/search/page-spans"
import {
  assertSafeChatPayload,
  boundSerializedContextForDispatch,
  ChatPayloadPolicyError,
  projectEvidenceForChat,
} from "../../../core/domain/security/chat-payload"

const WS_ID = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">
const DOC_ID = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">
const DV_ID = "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"dv">

function makePriorExchange(seq: number, overrides: Partial<PriorExchangeInput> = {}): PriorExchangeInput {
  return {
    turnId: `trn_${String(seq)}`,
    seq,
    question: "What was Core CPI in 2024?",
    answerText: "Core CPI was 2.8% in 2024.",
    entities: ["Core CPI"],
    periods: ["2024"],
    ...overrides,
  }
}

function makeAmbiguousItem(includeKind = true): EvidenceItem {
  return {
    itemVersionId: "itv_ambig",
    documentId: DOC_ID,
    documentVersionId: DV_ID,
    ...(includeKind ? { kind: "table" as const } : {}),
    entitled: true,
    suspect: false,
    sourceDeleted: false,
    title: "CPI Breakdown",
    documentEntities: ["Monetary Report"],
    cropUrl: "/v1/items/itm_1/crop",
    values: [
      {
        id: "c_head",
        value: 3.1,
        scale: 1,
        unitKind: "percent",
        currency: null,
        status: "labelled",
        errorAbs: null,
        axisSpan: null,
        headers: ["Headline CPI"],
        period: "2023",
      },
      {
        id: "c_core",
        value: 4.0,
        scale: 1,
        unitKind: "percent",
        currency: null,
        status: "labelled",
        errorAbs: null,
        axisSpan: null,
        headers: ["Core CPI"],
        period: "2023",
      },
      {
        id: "c_null",
        value: null,
        scale: 1,
        unitKind: "percent",
        currency: null,
        status: "unresolved",
        errorAbs: null,
        axisSpan: null,
        headers: ["Empty CPI"],
        period: "2023",
      },
      {
        id: "c_no_hdr",
        value: 2.0,
        scale: 1,
        unitKind: "percent",
        currency: null,
        status: "labelled",
        errorAbs: null,
        axisSpan: null,
        headers: [],
        period: "2023",
      },
    ],
  }
}

function makePageSpan(overrides: Partial<EvidencePageSpan> = {}): EvidencePageSpan {
  return {
    spanId: "pspn_0123456789abcdef0123456789",
    documentId: DOC_ID,
    documentVersionId: DV_ID,
    documentTitle: "Annual Monetary Outlook",
    editionPeriod: "2023",
    pageNo: 1,
    spanIndex: 0,
    textSha256: nodeHasher.sha256("sample-page-text"),
    normStart: 0,
    normEnd: 24,
    origStart: 0,
    origEnd: 24,
    offsetMap: [{ normOffset: 0, origOffset: 0, normLength: 24, origLength: 24 }],
    text: "Inflation eased quickly.",
    entitled: true,
    suspect: false,
    sourceDeleted: false,
    ...overrides,
  }
}

describe("C6 bounded conversation context and follow-up resolution edge cases", () => {
  it("handles empty inputs, zero caps, tiny budgets, and JSON-escape shrinking in selectBoundedExchanges", () => {
    expect(estimateContextTokens("")).toBe(0)
    expect(selectBoundedExchanges([])).toEqual({
      exchanges: [],
      totalTokens: 0,
      truncated: false,
      droppedExchanges: 0,
    })
    expect(selectBoundedExchanges([makePriorExchange(1)], { maxExchanges: 0 })).toMatchObject({
      exchanges: [],
      truncated: true,
      droppedExchanges: 1,
    })

    const tooTight = selectBoundedExchanges([makePriorExchange(1)], { maxTokens: 12 })
    expect(tooTight).toMatchObject({ exchanges: [], totalTokens: 0, truncated: true, droppedExchanges: 1 })

    const quoteHeavy = makePriorExchange(1, {
      question: "Q",
      answerText: '"'.repeat(400),
    })
    const fitted = selectBoundedExchanges([quoteHeavy], { maxTokens: 45 })
    expect(fitted.exchanges).toHaveLength(1)
    expect(fitted.totalTokens).toBeLessThanOrEqual(45)
    expect(fitted.truncated).toBe(true)

    const impossibleQuestion = makePriorExchange(1, {
      question: '"'.repeat(120),
      answerText: '"'.repeat(120),
    })
    const dropped = selectBoundedExchanges([impossibleQuestion], { maxTokens: 35 })
    expect(dropped.exchanges).toEqual([])
    expect(dropped.droppedExchanges).toBe(1)
  })

  it("covers period extraction deduplication, bare-year follow-ups, and request/nextQuery validation", () => {
    expect(extractPeriodsFromText("Q1 2024 vs q1 2024, 2024-03, Mar 2024, 2023 and 2023")).toEqual([
      "Q1 2024",
      "2024-03",
      "Mar 2024",
      "2023",
    ])
    expect(periodMatchesExplicit("2024", [])).toBe(true)
    expect(periodMatchesExplicit("---", ["2024"])).toBe(false)
    expect(periodMatchesExplicit("Q1 2023", ["2023"])).toBe(true)
    expect(isFollowUpQuestion("2023?")).toBe(true)
    expect(isFollowUpQuestion("What was Headline CPI in 2023?")).toBe(false)

    const noCtx = resolveFollowUpRetrievalQuery("And in 2023?", emptyConversationContext())
    expect(noCtx).toMatchObject({ retrievalQuery: "And in 2023?", usedPriorContext: false })

    const stopwordCtx = selectBoundedExchanges([
      makePriorExchange(1, { question: "What was that?", entities: [], periods: [] }),
    ])
    const fallbackQuery = resolveFollowUpRetrievalQuery("And that?", stopwordCtx)
    expect(fallbackQuery.usedPriorContext).toBe(true)
    expect(fallbackQuery.retrievalQuery).toBe("And that?")

    const ctx = selectBoundedExchanges([makePriorExchange(1)])
    const implicitPeriodCheck = validatePlannedRequests({
      question: "Tell me about Core CPI",
      context: ctx,
      planned: [
        { entity: "Core CPI", period: "2024" },
        { entity: "Core CPI", period: "2019" },
      ],
      scopeTexts: ["Core CPI", "2024"],
    })
    expect(implicitPeriodCheck.validated).toEqual([{ entity: "Core CPI", period: "2024" }])
    expect(implicitPeriodCheck.rejectedPeriodDrift).toBe(true)

    expect(validatePlannedNextQuery({ question: "And in 2023?", nextQuery: null })).toEqual({
      nextQuery: null,
      rejectedPeriodDrift: false,
    })
    expect(validatePlannedNextQuery({ question: "Explain CPI", nextQuery: "Core CPI 2024" })).toEqual({
      nextQuery: "Core CPI 2024",
      rejectedPeriodDrift: false,
    })
  })
})

describe("C6 follow-up guards (clarifications, cascading period rejection, span/planner filtering)", () => {
  it("formats controlled prompts for every clarification reason and safe fallback", () => {
    expect(formatControlledClarificationPrompt("ambiguous_series", ["A"])).toContain("ambiguous for the selected sources")
    expect(formatControlledClarificationPrompt("ambiguous_entity", ["Alpha", "Beta"])).toContain("entities")
    expect(formatControlledClarificationPrompt("ambiguous_period", ["2023", "2024"])).toContain("periods")
    expect(formatControlledClarificationPrompt("ambiguous_source", ["Doc A", "Doc B"])).toContain("selected sources")
  })

  it("cascades period rejections to derived and qualitative claims and checks quote explicit/edition periods", () => {
    const item = makeAmbiguousItem()
    const pack = {
      items: [item],
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
    }
    const refHead = { documentVersionId: DV_ID, itemVersionId: "itv_ambig", cellId: "c_head" }
    const refCore = { documentVersionId: DV_ID, itemVersionId: "itv_ambig", cellId: "c_core" }
    const baseVerified = verifyDraft(
      {
        sentences: [
          {
            kind: "numeric",
            sentenceId: "n_1",
            entity: "Headline CPI",
            metric: "Headline CPI",
            period: "2023",
            value: 3.1,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
            ref: refHead,
          },
          {
            kind: "numeric",
            sentenceId: "n_2",
            entity: "Core CPI",
            metric: "Core CPI",
            period: "2023",
            value: 4.0,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
            ref: refCore,
          },
          {
            kind: "derived",
            sentenceId: "d_1",
            op: "diff",
            inputs: [refHead, refCore],
            value: 0.9,
            unit: { kind: "percent", scale: "one" },
            hedged: false,
          },
          {
            kind: "qualitative",
            sentenceId: "ql_1",
            relation: "above",
            subject: refCore,
            object: [refHead],
          },
          { kind: "framing", sentenceId: "f_1", templateId: "intro.found" },
        ],
      },
      pack,
      { interpolatedEligible: false },
    )

    expect(enforceConversationPeriodGuard(baseVerified, []).rejectedCount).toBe(0)

    const quoteSpan = makePageSpan({ editionPeriod: "2023" })
    const undatedSpan = makePageSpan({ editionPeriod: null })
    const withQuotes: VerifiedDraft = {
      sentences: [
        ...baseVerified.sentences,
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_explicit_ok",
            quote: "Inflation eased quickly.",
            period: "2024",
            spanRef: {
              spanId: quoteSpan.spanId,
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: quoteSpan.textSha256,
              normStart: 0,
              normEnd: 24,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: {
            spanId: quoteSpan.spanId,
            documentId: DOC_ID,
            documentVersionId: DV_ID,
            documentTitle: quoteSpan.documentTitle,
            editionPeriod: "2023",
            pageNo: 1,
            textSha256: quoteSpan.textSha256,
            normStart: 0,
            normEnd: 24,
            origStart: 0,
            origEnd: 24,
            spanText: quoteSpan.text,
            localNormStart: 0,
            localNormEnd: 24,
            quote: quoteSpan.text,
          },
        },
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_edition_mismatch",
            quote: "Inflation eased quickly.",
            spanRef: {
              spanId: quoteSpan.spanId,
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: quoteSpan.textSha256,
              normStart: 0,
              normEnd: 24,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: {
            spanId: quoteSpan.spanId,
            documentId: DOC_ID,
            documentVersionId: DV_ID,
            documentTitle: quoteSpan.documentTitle,
            editionPeriod: "2023",
            pageNo: 1,
            textSha256: quoteSpan.textSha256,
            normStart: 0,
            normEnd: 24,
            origStart: 0,
            origEnd: 24,
            spanText: quoteSpan.text,
            localNormStart: 0,
            localNormEnd: 24,
            quote: quoteSpan.text,
          },
        },
        {
          sentence: {
            kind: "quote",
            sentenceId: "q_undated_ok",
            quote: "Inflation eased quickly.",
            spanRef: {
              spanId: undatedSpan.spanId,
              documentVersionId: DV_ID,
              pageNo: 1,
              textSha256: undatedSpan.textSha256,
              normStart: 0,
              normEnd: 24,
            },
          },
          verdict: { ok: true, estimated: false },
          resolvedSpan: {
            spanId: undatedSpan.spanId,
            documentId: DOC_ID,
            documentVersionId: DV_ID,
            documentTitle: undatedSpan.documentTitle,
            editionPeriod: null,
            pageNo: 1,
            textSha256: undatedSpan.textSha256,
            normStart: 0,
            normEnd: 24,
            origStart: 0,
            origEnd: 24,
            spanText: undatedSpan.text,
            localNormStart: 0,
            localNormEnd: 24,
            quote: undatedSpan.text,
          },
        },
      ],
    }

    const guarded = enforceConversationPeriodGuard(withQuotes, ["2024"])
    const verdicts = new Map(guarded.verified.sentences.map((s) => [s.sentence.sentenceId, s.verdict]))
    expect(verdicts.get("n_1")).toEqual({ ok: false, reason: "binding_period" })
    expect(verdicts.get("d_1")).toEqual({ ok: false, reason: "input_unverified" })
    expect(verdicts.get("ql_1")).toEqual({ ok: false, reason: "input_unverified" })
    expect(verdicts.get("q_explicit_ok")).toEqual({ ok: true, estimated: false })
    expect(verdicts.get("q_edition_mismatch")).toEqual({ ok: false, reason: "binding_period" })
    expect(verdicts.get("q_undated_ok")).toEqual({ ok: true, estimated: false })
  })

  it("validates planner clarifications against accessible spans and falls back to deterministic ambiguity", () => {
    const item = makeAmbiguousItem()
    const okSpanA = makePageSpan({ documentTitle: "Spring Report", editionPeriod: "2023" })
    const okSpanB = makePageSpan({ documentTitle: "Autumn Report", editionPeriod: "2024" })
    const deniedSpan = makePageSpan({ documentTitle: "Secret Report", entitled: false })

    const plannerFromSpans = detectScopeAmbiguity({
      question: "Compare reports",
      context: emptyConversationContext(),
      items: [],
      pageSpans: [okSpanA, okSpanB, deniedSpan],
      plannerClarification: {
        reason: "ambiguous_source",
        prompt: "Pick a report",
        candidates: ["spring report", "autumn report", "secret report"],
      },
    })
    expect(plannerFromSpans).toMatchObject({
      reason: "ambiguous_source",
      candidates: ["Autumn Report", "Spring Report"],
      source: "planner",
    })

    const fallbackToDeterministic = detectScopeAmbiguity({
      question: "What was CPI in 2023?",
      context: emptyConversationContext(),
      items: [item],
      plannerClarification: {
        reason: "ambiguous_entity",
        prompt: "Pick",
        candidates: ["Invented Only"],
      },
    })
    expect(fallbackToDeterministic).toMatchObject({
      reason: "ambiguous_series",
      source: "scope_ambiguity",
      candidates: ["Core CPI", "Headline CPI"],
    })

    expect(
      detectScopeAmbiguity({
        question: "2023?",
        context: emptyConversationContext(),
        items: [item],
      }),
    ).toBeNull()

    expect(
      detectScopeAmbiguity({
        question: "What was CPI in 2025?",
        context: emptyConversationContext(),
        items: [item],
      }),
    ).toBeNull()
  })
})

describe("C6 chat payload policy allowlist and page-span normalization/chunking edge cases", () => {
  it("enforces payload structure, array text parts, secret scrubbing, and forbidden content patterns", () => {
    const item = makeAmbiguousItem()
    expect(projectEvidenceForChat(item).kind).toBe("table")
    expect("kind" in projectEvidenceForChat(makeAmbiguousItem(false))).toBe(false)

    const smallCtx = selectBoundedExchanges([makePriorExchange(1)])
    expect(boundSerializedContextForDispatch(smallCtx)).toBe(smallCtx)

    expect(() =>
      assertSafeChatPayload({
        kind: "chat",
        messages: [{ role: "user", content: [{ type: "text", text: "Safe text part" }] }],
      }),
    ).not.toThrow()

    expect(() => assertSafeChatPayload(null)).toThrow(ChatPayloadPolicyError)
    expect(() =>
      assertSafeChatPayload({ kind: "chat", messages: [{ role: "user", content: "ok" }], tools: [{ name: "x" }] }),
    ).toThrow(ChatPayloadPolicyError)
    expect(() => assertSafeChatPayload({ kind: "chat", messages: [null] })).toThrow(ChatPayloadPolicyError)
    expect(() => assertSafeChatPayload({ kind: "chat", messages: [{ role: "user", content: 42 }] })).toThrow(
      ChatPayloadPolicyError,
    )
    expect(() =>
      assertSafeChatPayload({
        kind: "chat",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid" } }] }],
      }),
    ).toThrow(ChatPayloadPolicyError)
    expect(() =>
      assertSafeChatPayload(
        { kind: "chat", messages: [{ role: "user", content: "contains local-canary-val inside text" }] },
        { forbiddenSecrets: ["", "local-canary-val"] },
      ),
    ).toThrow(ChatPayloadPolicyError)
    expect(() =>
      assertSafeChatPayload({
        kind: "chat",
        messages: [{ role: "user", content: "data:image/png;base64,AAAA" }],
      }),
    ).toThrow(ChatPayloadPolicyError)
  })

  it("classifies every page text state, chunks long/unbroken text, and maps non-1:1 whitespace offsets", () => {
    const sha = nodeHasher.sha256("hello")
    expect(classifyPageTextState({ status: "blank", hasText: false, textSha256: null }, null)).toBe("blank")
    expect(classifyPageTextState({ status: "failed", hasText: false, textSha256: null }, null)).toBe("failed_import")
    expect(classifyPageTextState({ status: "ok", hasText: false, textSha256: null }, null)).toBe("scan_no_text")
    expect(classifyPageTextState({ status: "ok", hasText: true, textSha256: null }, null)).toBe("missing_text")
    expect(classifyPageTextState({ status: "ok", hasText: true, textSha256: sha }, "   \u200b  ")).toBe("missing_text")
    expect(classifyPageTextState({ status: "ok", hasText: false, textSha256: sha }, "   \ufeff  ")).toBe("scan_no_text")
    expect(classifyPageTextState({ status: "partial", hasText: true, textSha256: sha }, "Hello world")).toBe("indexed")

    expect(
      chunkPageTextSpans({
        hasher: nodeHasher,
        workspaceId: WS_ID,
        corpusId: "crp_1",
        documentId: DOC_ID,
        documentVersionId: DV_ID,
        pageNo: 1,
        textSha256: sha,
        rawText: "   \u200b\r\n   ",
      }),
    ).toEqual([])

    const unbroken = "A".repeat(260)
    const unbrokenSpans = chunkPageTextSpans({
      hasher: nodeHasher,
      workspaceId: WS_ID,
      corpusId: "crp_1",
      documentId: DOC_ID,
      documentVersionId: DV_ID,
      pageNo: 1,
      textSha256: nodeHasher.sha256(unbroken),
      rawText: unbroken,
      targetChars: 100,
      maxChars: 110,
      overlapChars: 20,
      maxSpans: 2,
    })
    expect(unbrokenSpans).toHaveLength(2)

    const wordsOnly = Array.from({ length: 45 }, (_, i) => `word${String(i)}`).join(" ")
    const wordSpans = chunkPageTextSpans({
      hasher: nodeHasher,
      workspaceId: WS_ID,
      corpusId: "crp_1",
      documentId: DOC_ID,
      documentVersionId: DV_ID,
      pageNo: 1,
      textSha256: nodeHasher.sha256(wordsOnly),
      rawText: wordsOnly,
      targetChars: 100,
      maxChars: 120,
      overlapChars: 25,
    })
    expect(wordSpans.length).toBeGreaterThan(1)

    const normalized = normalizePageTextWithMap("  Alpha\u200b   Beta  \t")
    expect(normalized.normalizedText).toBe("Alpha Beta")
    const spaceIdx = normalized.normalizedText.indexOf(" ")
    const sliced = sliceOffsetMap(normalized.segments, { normStart: spaceIdx, normEnd: spaceIdx + 1 })
    expect(sliced).toHaveLength(1)
    expect(sliced[0].origLength).toBe(3)
    expect(mapNormalizedRangeToOriginal(normalized.segments, { normStart: spaceIdx, normEnd: spaceIdx + 1 })).toEqual({
      origStart: 8,
      origEnd: 11,
    })
    expect(mapNormalizedRangeToOriginal(normalized.segments, { normStart: -1, normEnd: 2 })).toBeNull()
    expect(mapNormalizedRangeToOriginal([], { normStart: 0, normEnd: 2 })).toBeNull()
    expect(mapNormalizedRangeToOriginal(normalized.segments, { normStart: 50, normEnd: 55 })).toBeNull()
  })
})
