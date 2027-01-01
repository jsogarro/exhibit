import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import {
  dimensionOf,
  verifyNumeric,
  type EvidenceItem,
  type EvidencePack,
  type EvidencePageSpan,
  type EvidenceValue,
} from "../../../core/domain/answer/binding"
import { ChatAnswerDraftSchema, type QuoteClaim } from "../../../core/domain/answer/draft.schema"
import {
  answerText,
  coverageText,
  formatValue,
  releaseAnswer,
  type ReleasedSpanHighlight,
} from "../../../core/domain/answer/release"
import { mapQuoteToWordBoxes } from "../../../core/domain/answer/span-geometry"
import { verifyQuote } from "../../../core/domain/answer/quote"
import { verifyDraft, type VerifiedDraft } from "../../../core/domain/answer/verifier"
import type { PageWordBox } from "../../../core/domain/extraction/stage1/tables"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"

const WS_ID = "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">
const DOC_ID = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">
const DV_ID = "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"dv">
const ASK_ID = "ask_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ask">

function buildSpan(rawText: string, overrides: Partial<EvidencePageSpan> = {}): EvidencePageSpan {
  const textSha256 = nodeHasher.sha256(rawText)
  const built = chunkPageTextSpans({
    hasher: nodeHasher,
    workspaceId: WS_ID,
    corpusId: "crp_1",
    documentId: DOC_ID,
    documentVersionId: DV_ID,
    pageNo: 2,
    textSha256,
    rawText,
  })[0]
  return {
    spanId: built.spanId,
    documentId: built.documentId,
    documentVersionId: built.documentVersionId,
    documentTitle: "Monetary Policy Report",
    editionPeriod: "2024",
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

function makeQuoteClaim(span: EvidencePageSpan, overrides: Partial<QuoteClaim> = {}): QuoteClaim {
  return {
    kind: "quote",
    sentenceId: "q_1",
    quote: span.text,
    spanRef: {
      spanId: span.spanId,
      documentVersionId: span.documentVersionId,
      pageNo: span.pageNo,
      textSha256: span.textSha256,
      normStart: span.normStart,
      normEnd: span.normEnd,
    },
    ...overrides,
  }
}

function packOf(spans?: readonly EvidencePageSpan[]): EvidencePack {
  return {
    items: [],
    ...(spans === undefined ? {} : { pageSpans: spans }),
    coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
  }
}

function boxesOnLine(words: readonly string[], y: number, startX = 0.08): PageWordBox[] {
  return words.map((text, idx) => ({ text, x: startX + idx * 0.08, y, w: 0.07, h: 0.02 }))
}

function makeEvidenceValue(overrides: Partial<EvidenceValue> = {}): EvidenceValue {
  return {
    id: "v_1",
    value: 5.5,
    scale: 1,
    unitKind: "percent",
    currency: null,
    status: "labelled",
    errorAbs: null,
    axisSpan: null,
    headers: ["Core CPI"],
    period: "2024",
    ...overrides,
  }
}

function makeEvidenceItem(overrides: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    itemVersionId: "itv_1",
    documentVersionId: DV_ID,
    documentId: DOC_ID,
    entitled: true,
    suspect: false,
    sourceDeleted: false,
    title: "Inflation Rate",
    documentEntities: ["Central Bank"],
    cropUrl: "/v1/items/itm_1/crop",
    values: [makeEvidenceValue()],
    ...overrides,
  }
}

describe("C6 quote verifier period, currency, scale, basis points, sign, and offset edge cases", () => {
  it("matches quarterly, FY, and edition-fallback periods and rejects empty or conflicting quarters", () => {
    const q1Span = buildSpan("Core inflation reached 3.1% in Q1 2024.")
    const undatedSpan = buildSpan("Policy remained restrictive at 4.0%.", { editionPeriod: "2024" })
    const noEditionSpan = buildSpan("Policy remained restrictive at 4.0%.", { editionPeriod: null })

    expect(verifyQuote(makeQuoteClaim(q1Span, { period: "2024" }), packOf([q1Span])).verdict).toEqual({
      ok: true,
      estimated: false,
    })
    expect(verifyQuote(makeQuoteClaim(q1Span, { period: "FY2024" }), packOf([q1Span])).verdict).toEqual({
      ok: true,
      estimated: false,
    })
    expect(verifyQuote(makeQuoteClaim(q1Span, { period: "Q2 2024" }), packOf([q1Span])).verdict).toEqual({
      ok: false,
      reason: "binding_period",
    })
    expect(verifyQuote(makeQuoteClaim(q1Span, { period: "---" }), packOf([q1Span])).verdict).toEqual({
      ok: false,
      reason: "binding_period",
    })
    expect(verifyQuote(makeQuoteClaim(undatedSpan, { period: "2024" }), packOf([undatedSpan])).verdict).toEqual({
      ok: true,
      estimated: false,
    })
    expect(verifyQuote(makeQuoteClaim(noEditionSpan, { period: "2024" }), packOf([noEditionSpan])).verdict).toEqual({
      ok: false,
      reason: "binding_period",
    })
  })

  it("verifies prefix/suffix currencies, custom codes, basis points, scales, plain numbers, and sign checks", () => {
    const multiSpan = buildSpan(
      "Rates rose 25 bps as sales hit 50 euros, 20 GBP, £10 billion, ¥100 trillion, CHF 15 thousand, and -2.4%.",
    )
    const pack = packOf([multiSpan])

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "bp", scale: "one" }, claimedValue: 25 }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "currency", currency: "EUR", scale: "one" }, claimedValue: 50 }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "currency", currency: "GBP", scale: "billion" }, claimedValue: 10 }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "currency", currency: "JPY", scale: "trillion" }, claimedValue: 100 }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "currency", currency: "CHF", scale: "thousand" } }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "currency", scale: "one" } }),
        pack,
      ).verdict,
    ).toEqual({ ok: true, estimated: false })

    expect(
      verifyQuote(
        makeQuoteClaim(multiSpan, { unit: { kind: "percent", scale: "one" }, claimedValue: 2.4 }),
        pack,
      ).verdict,
    ).toEqual({ ok: false, reason: "sign" })

    expect(
      verifyQuote(makeQuoteClaim(multiSpan, { claimedValue: 20 }), pack).verdict,
    ).toEqual({ ok: true, estimated: false })
  })

  it("rejects mismatched bp/percent/currency/scale units, missing numbers, missing spans, and invalid offsets", () => {
    const proseOnlySpan = buildSpan("Inflation expectations remained anchored across households.")
    const numSpan = buildSpan("Output grew 12 thousand units.")
    const noMapSpan = buildSpan("Growth stayed at 12 thousand.", { offsetMap: [] })

    expect(verifyQuote(makeQuoteClaim(proseOnlySpan), packOf()).verdict).toEqual({
      ok: false,
      reason: "ref_unknown",
    })
    expect(
      verifyQuote(
        makeQuoteClaim(proseOnlySpan, {
          spanRef: {
            spanId: proseOnlySpan.spanId,
            documentVersionId: DV_ID,
            pageNo: 2,
            textSha256: proseOnlySpan.textSha256,
            normStart: 10,
            normEnd: 10,
          },
        }),
        packOf([proseOnlySpan]),
      ).verdict,
    ).toEqual({ ok: false, reason: "span_offsets" })

    expect(
      verifyQuote(makeQuoteClaim(proseOnlySpan, { unit: { kind: "percent", scale: "one" } }), packOf([proseOnlySpan]))
        .verdict,
    ).toEqual({ ok: false, reason: "binding_unit" })
    expect(
      verifyQuote(makeQuoteClaim(proseOnlySpan, { unit: { kind: "bp", scale: "one" } }), packOf([proseOnlySpan]))
        .verdict,
    ).toEqual({ ok: false, reason: "binding_unit" })
    expect(
      verifyQuote(
        makeQuoteClaim(proseOnlySpan, { unit: { kind: "currency", currency: "USD", scale: "one" } }),
        packOf([proseOnlySpan]),
      ).verdict,
    ).toEqual({ ok: false, reason: "binding_unit" })
    expect(
      verifyQuote(makeQuoteClaim(proseOnlySpan, { claimedValue: 5 }), packOf([proseOnlySpan])).verdict,
    ).toEqual({ ok: false, reason: "value" })
    expect(
      verifyQuote(
        makeQuoteClaim(numSpan, { unit: { kind: "number", scale: "million" } }),
        packOf([numSpan]),
      ).verdict,
    ).toEqual({ ok: false, reason: "binding_unit" })
    expect(
      verifyQuote(
        makeQuoteClaim(numSpan, { unit: { kind: "number", scale: "one" }, claimedValue: 12 }),
        packOf([numSpan]),
      ).verdict,
    ).toEqual({ ok: false, reason: "binding_unit" })

    const unmapped = verifyQuote(makeQuoteClaim(noMapSpan), packOf([noMapSpan]))
    expect(unmapped.verdict).toEqual({ ok: true, estimated: false })
    expect(unmapped.resolvedSpan?.origStart).toBeNull()
    expect(unmapped.resolvedSpan?.origEnd).toBeNull()
  })
})

describe("C6 span geometry edge cases (invalid dims/rotation, token stream, offset tie-breaks, multiline)", () => {
  it("falls back safely on NaN/non-cardinal rotation, invalid explicit or bbox dims, and empty/unmatched tokens", () => {
    const boxes = boxesOnLine(["Core", "inflation", "eased."], 0.2)
    const baseInput = {
      quote: "Core inflation eased.",
      spanText: "Core inflation eased.",
      localNormStart: 0,
      localNormEnd: 21,
      origStart: 0,
      origEnd: 21,
      rawPageText: "Core inflation eased.",
      wordBoxes: boxes,
    }

    const nanRot = mapQuoteToWordBoxes({ ...baseInput, pageMeta: { widthPt: 612, heightPt: 792, rotation: Number.NaN } })
    expect(nanRot).toMatchObject({ status: "quote_only", rotation: 0, reason: "unsupported_rotation" })

    const nonCardinal = mapQuoteToWordBoxes({ ...baseInput, pageMeta: { widthPt: 612, heightPt: 792, rotation: 45 } })
    expect(nonCardinal).toMatchObject({ status: "quote_only", reason: "unsupported_rotation" })

    const negWidth = mapQuoteToWordBoxes({ ...baseInput, pageMeta: { widthPt: -10, heightPt: 792, rotation: 0 } })
    expect(negWidth).toMatchObject({ status: "quote_only", reason: "missing_dimensions" })

    const badBboxDims = mapQuoteToWordBoxes({
      ...baseInput,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0, bboxPageDimensions: { widthPt: 0, heightPt: 792 } },
    })
    expect(badBboxDims).toMatchObject({ status: "quote_only", reason: "missing_dimensions" })

    const punctQuote = mapQuoteToWordBoxes({
      ...baseInput,
      quote: "---",
      pageMeta: { widthPt: null, heightPt: null, rotation: 0 },
    })
    expect(punctQuote).toMatchObject({ status: "quote_only", reason: "no_word_match" })

    const noisyBoxes: PageWordBox[] = [
      { text: "Invalid", x: -0.5, y: 0.1, w: 0.05, h: 0.02 },
      { text: "---", x: 0.1, y: 0.1, w: 0.05, h: 0.02 },
      { text: "Core inflation", x: 0.15, y: 0.2, w: 0.14, h: 0.02 },
      { text: "eased.", x: 0.3, y: 0.35, w: 0.08, h: 0.02 },
    ]
    const multiline = mapQuoteToWordBoxes({
      ...baseInput,
      wordBoxes: noisyBoxes,
      pageMeta: { widthPt: null, heightPt: null, rotation: 0 },
    })
    expect(multiline.status).toBe("mapped")
    expect(multiline.boxes).toHaveLength(2)
  })

  it("uses rawPageText context fallback, rejects offset-inconsistent context winners, and breaks tied context via offset", () => {
    const rawPage =
      "Intro section. Core inflation eased sharply. " +
      "Middle filler words padding the distance between occurrences here. " +
      "Conclusion note. Core inflation eased gradually."
    const wordBoxes: PageWordBox[] = [
      ...boxesOnLine(["Intro", "section.", "Core", "inflation", "eased", "sharply."], 0.1),
      ...boxesOnLine(["Middle", "filler", "words", "padding", "the", "distance", "between", "occurrences", "here."], 0.4),
      ...boxesOnLine(["Conclusion", "note.", "Core", "inflation", "eased", "gradually."], 0.8),
    ]
    const quote = "Core inflation eased"
    const secondIdx = rawPage.lastIndexOf(quote)

    const fallbackCtx = mapQuoteToWordBoxes({
      quote,
      spanText: quote,
      localNormStart: 0,
      localNormEnd: quote.length,
      origStart: secondIdx,
      origEnd: secondIdx + quote.length,
      rawPageText: rawPage,
      wordBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(fallbackCtx.status).toBe("mapped")
    expect(fallbackCtx.boxes[0].y).toBeCloseTo(0.8, 2)

    const inconsistentOffset = mapQuoteToWordBoxes({
      quote,
      spanText: "Conclusion note. Core inflation eased gradually.",
      localNormStart: 17,
      localNormEnd: 37,
      origStart: 0,
      origEnd: 20,
      rawPageText: rawPage,
      wordBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(inconsistentOffset).toMatchObject({ status: "quote_only", reason: "ambiguous_match" })

    const tiedBoxes: PageWordBox[] = [
      ...boxesOnLine(["Core", "inflation", "eased"], 0.1),
      ...boxesOnLine(["filler", "one", "two", "three", "four", "five", "six", "seven"], 0.4),
      ...boxesOnLine(["Core", "inflation", "eased"], 0.8),
    ]
    const tiedRaw = "Core inflation eased filler one two three four five six seven Core inflation eased"
    const offsetResolved = mapQuoteToWordBoxes({
      quote,
      spanText: quote,
      localNormStart: 0,
      localNormEnd: quote.length,
      origStart: tiedRaw.lastIndexOf(quote),
      origEnd: tiedRaw.length,
      rawPageText: tiedRaw,
      wordBoxes: tiedBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(offsetResolved.status).toBe("mapped")
    expect(offsetResolved.boxes[0].y).toBeCloseTo(0.8, 2)
  })
})

describe("C6 numeric binding and answer release projection edge cases", () => {
  it("handles bp/unknown currency dimensions, title fallback, ambiguity, and interpolated eligibility rules", () => {
    expect(dimensionOf("bp", null)).toBe("percent")
    expect(dimensionOf("currency", null)).toBe("currency:?")

    const ref = { documentVersionId: DV_ID, itemVersionId: "itv_1", cellId: "v_1" }
    const baseClaim = {
      kind: "numeric" as const,
      sentenceId: "s_1",
      entity: "Central Bank",
      metric: "Inflation Rate",
      period: "2024",
      value: 5.5,
      unit: { kind: "percent" as const, scale: "one" as const },
      hedged: false,
      ref,
    }
    const emptyHeaderPack: EvidencePack = {
      items: [makeEvidenceItem({ values: [makeEvidenceValue({ headers: [] })] })],
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
    }
    expect(verifyNumeric(baseClaim, emptyHeaderPack, { interpolatedEligible: false }).verdict).toEqual({
      ok: true,
      estimated: false,
    })

    const deletedPack: EvidencePack = { ...emptyHeaderPack, items: [makeEvidenceItem({ sourceDeleted: true })] }
    expect(verifyNumeric(baseClaim, deletedPack, { interpolatedEligible: false }).verdict).toEqual({
      ok: false,
      reason: "source_deleted",
    })

    const unresolvedPack: EvidencePack = {
      ...emptyHeaderPack,
      items: [makeEvidenceItem({ values: [makeEvidenceValue({ status: "unresolved" })] })],
    }
    expect(verifyNumeric(baseClaim, unresolvedPack, { interpolatedEligible: false }).verdict).toEqual({
      ok: false,
      reason: "no_value",
    })

    const ambigPack: EvidencePack = {
      ...emptyHeaderPack,
      items: [
        makeEvidenceItem({
          values: [
            makeEvidenceValue({ id: "v_1", headers: [], value: 5.5 }),
            makeEvidenceValue({ id: "v_2", headers: [], value: 6.2 }),
          ],
        }),
      ],
    }
    expect(verifyNumeric(baseClaim, ambigPack, { interpolatedEligible: false }).verdict).toEqual({
      ok: false,
      reason: "ambiguous_binding",
    })

    const interpNoErrPack: EvidencePack = {
      ...emptyHeaderPack,
      items: [makeEvidenceItem({ values: [makeEvidenceValue({ headers: [], status: "interpolated", errorAbs: null })] })],
    }
    expect(verifyNumeric(baseClaim, interpNoErrPack, { interpolatedEligible: true }).verdict).toEqual({
      ok: false,
      reason: "exact_on_estimate",
    })
    expect(
      verifyNumeric({ ...baseClaim, hedged: true }, interpNoErrPack, { interpolatedEligible: true }).verdict,
    ).toEqual({ ok: false, reason: "ineligible_estimate" })

    const interpPack: EvidencePack = {
      ...emptyHeaderPack,
      items: [
        makeEvidenceItem({
          values: [makeEvidenceValue({ headers: [], status: "interpolated", errorAbs: 0.2, axisSpan: 10 })],
        }),
      ],
    }
    expect(verifyNumeric({ ...baseClaim, hedged: true }, interpPack, { interpolatedEligible: true }).verdict).toEqual({
      ok: true,
      estimated: true,
    })
    expect(verifyNumeric({ ...baseClaim, hedged: true }, interpPack, { interpolatedEligible: false }).verdict).toEqual({
      ok: false,
      reason: "ineligible_estimate",
    })
    expect(
      verifyNumeric({ ...baseClaim, hedged: true, value: 9.0 }, interpPack, { interpolatedEligible: true }).verdict,
    ).toEqual({ ok: false, reason: "value" })
  })

  it("formats currency/bp/scale/estimated values and renders highlights, coverage, framing, and withheld lines", () => {
    expect(formatValue(-25, { kind: "bp", scale: "one" }, true)).toBe("about -25 bp")
    expect(formatValue(12, { kind: "currency", currency: "CHF", scale: "million" }, false)).toBe("CHF 12 million")
    expect(formatValue(4, { kind: "number", scale: "thousand" }, false)).toBe("4 thousand")
    expect(formatValue(4, { kind: "currency", scale: "one" }, false)).toBe(" 4")

    const cov = { requested: ["A", "B"], found: ["A"], missing: ["B"], inaccessible: 2, excludedSuspect: [] }
    expect(coverageText(cov)).toBe("Found: A. Not found in the available sources: B. 2 sources could not be accessed.")

    const span = buildSpan("Inflation reached 3.1% in 2024.")
    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        { kind: "framing", sentenceId: "f_1", templateId: "intro.found" },
        {
          kind: "coverage",
          sentenceId: "c_1",
          requested: cov.requested,
          found: cov.found,
          missing: cov.missing,
          inaccessible: cov.inaccessible,
        },
        makeQuoteClaim(span, { sentenceId: "q_1" }),
      ],
    })
    const verified = verifyDraft(draft, { items: [], pageSpans: [span], coverage: cov }, { interpolatedEligible: false })
    const orphanQuote: VerifiedDraft = {
      sentences: [
        ...verified.sentences,
        { sentence: makeQuoteClaim(span, { sentenceId: "q_orphan" }), verdict: { ok: true, estimated: false } },
      ],
    }
    const highlight: ReleasedSpanHighlight = {
      status: "mapped",
      boxes: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
      pageWidthPt: 612,
      pageHeightPt: 792,
      rotation: 0,
    }
    const highlightKey = `${span.spanId}|${String(span.normStart)}:${String(span.normEnd)}`
    const released = releaseAnswer({
      askId: ASK_ID,
      question: "What was inflation in 2024?",
      coverage: cov,
      verified: orphanQuote,
      capReached: "budget",
      clarification: { reason: "ambiguous_period", prompt: "Which period?", candidates: ["2023", "2024"], source: "planner" },
      spanHighlights: new Map([[highlightKey, highlight]]),
    })
    expect(released.state).toBe("partial")
    expect(released.capReached).toBe("budget")
    expect(released.clarification?.reason).toBe("ambiguous_period")
    expect(released.withheld.count).toBe(1)
    expect(released.withheld.byReason.no_evidence).toBe(1)
    expect(released.sentences.find((s) => s.id === "q_1")?.spanRefs?.[0].highlight).toEqual(highlight)
    expect(answerText(released)).toContain("1 statement did not match the extracted data")

    const cleanReleased = releaseAnswer({
      askId: ASK_ID,
      question: "What was inflation in 2024?",
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
      verified: { sentences: verified.sentences.filter((s) => s.sentence.sentenceId === "q_1") },
    })
    expect(cleanReleased.withheld.count).toBe(0)
    expect(answerText(cleanReleased)).toContain("Inflation reached 3.1% in 2024.")
  })
})
