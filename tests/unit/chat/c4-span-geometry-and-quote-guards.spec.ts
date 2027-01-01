import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import type { EvidencePageSpan, EvidencePack } from "../../../core/domain/answer/binding"
import { ChatAnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { mapQuoteToWordBoxes } from "../../../core/domain/answer/span-geometry"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import type { PageWordBox } from "../../../core/domain/extraction/stage1/tables"
import type { Id } from "../../../core/domain/ids"
import { chunkPageTextSpans } from "../../../core/domain/search/page-spans"

function buildSpan(rawText: string): EvidencePageSpan {
  const sha = nodeHasher.sha256(rawText)
  const built = chunkPageTextSpans({
    hasher: nodeHasher,
    workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"ws">,
    corpusId: "crp_1",
    documentId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">,
    documentVersionId: "dv_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"dv">,
    pageNo: 1,
    textSha256: sha,
    rawText,
  })[0]
  return {
    spanId: built.spanId,
    documentId: built.documentId,
    documentVersionId: built.documentVersionId,
    documentTitle: "Annual Report",
    editionPeriod: "2025",
    pageNo: 1,
    spanIndex: 0,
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
  }
}

function lineWordBoxes(words: readonly string[], y: number, startX = 0.1): PageWordBox[] {
  return words.map((text, idx) => ({
    text,
    x: startX + idx * 0.08,
    y,
    w: 0.07,
    h: 0.02,
  }))
}

describe("C4 multi-number prose unit/period reassignment guard", () => {
  it("prevents reassigning a year or another number in multi-number prose to a different unit", () => {
    const raw = "Revenue was $100 million while margin was 2.4% in 2025."
    const span = buildSpan(raw)
    const spanRef = {
      spanId: span.spanId,
      documentVersionId: span.documentVersionId,
      pageNo: 1,
      textSha256: span.textSha256,
      normStart: span.normStart,
      normEnd: span.normEnd,
    }
    const pack: EvidencePack = {
      items: [],
      pageSpans: [span],
      coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] },
    }

    const draft = ChatAnswerDraftSchema.parse({
      sentences: [
        {
          kind: "quote",
          sentenceId: "ok_usd",
          quote: raw,
          spanRef,
          period: "2025",
          unit: { kind: "currency", currency: "USD", scale: "million" },
          claimedValue: 100,
        },
        {
          kind: "quote",
          sentenceId: "ok_pct",
          quote: raw,
          spanRef,
          period: "2025",
          unit: { kind: "percent", scale: "one" },
          claimedValue: 2.4,
        },
        {
          kind: "quote",
          sentenceId: "bad_year_as_pct",
          quote: raw,
          spanRef,
          period: "2025",
          unit: { kind: "percent", scale: "one" },
          claimedValue: 2025,
        },
        {
          kind: "quote",
          sentenceId: "bad_usd_as_pct",
          quote: raw,
          spanRef,
          period: "2025",
          unit: { kind: "percent", scale: "one" },
          claimedValue: 100,
        },
        {
          kind: "quote",
          sentenceId: "bad_pct_as_usd",
          quote: raw,
          spanRef,
          period: "2025",
          unit: { kind: "currency", currency: "USD", scale: "million" },
          claimedValue: 2.4,
        },
      ],
    })

    const verified = verifyDraft(draft, pack, { interpolatedEligible: false })
    const byId = new Map(verified.sentences.map((s) => [s.sentence.sentenceId, s.verdict]))

    expect(byId.get("ok_usd")).toEqual({ ok: true, estimated: false })
    expect(byId.get("ok_pct")).toEqual({ ok: true, estimated: false })
    expect(byId.get("bad_year_as_pct")?.ok).toBe(false)
    expect(byId.get("bad_usd_as_pct")?.ok).toBe(false)
    expect(byId.get("bad_pct_as_usd")?.ok).toBe(false)
  })
})

describe("C4 word-box geometry mapping (repeated phrases, rotation, dimensions, quote-only fallback)", () => {
  it("resolves repeated phrases to the exact targeted occurrence using surrounding context and offsets, never guessing the first", () => {
    const rawPage =
      "Overview: Core inflation eased after energy fell. " +
      "Outlook: Core inflation eased during late 2025."
    const wordBoxes: PageWordBox[] = [
      ...lineWordBoxes(["Overview:", "Core", "inflation", "eased", "after", "energy", "fell."], 0.12),
      ...lineWordBoxes(["Outlook:", "Core", "inflation", "eased", "during", "late", "2025."], 0.62),
    ]
    const quote = "Core inflation eased"
    const firstIdx = rawPage.indexOf(quote)
    const secondIdx = rawPage.indexOf(quote, firstIdx + 1)

    const secondMapped = mapQuoteToWordBoxes({
      quote,
      spanText: rawPage,
      localNormStart: secondIdx,
      localNormEnd: secondIdx + quote.length,
      origStart: secondIdx,
      origEnd: secondIdx + quote.length,
      rawPageText: rawPage,
      wordBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(secondMapped.status).toBe("mapped")
    expect(secondMapped.boxes).toHaveLength(1)
    expect(secondMapped.boxes[0].y).toBeCloseTo(0.62, 2)

    const firstMapped = mapQuoteToWordBoxes({
      quote,
      spanText: rawPage,
      localNormStart: firstIdx,
      localNormEnd: firstIdx + quote.length,
      origStart: firstIdx,
      origEnd: firstIdx + quote.length,
      rawPageText: rawPage,
      wordBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(firstMapped.status).toBe("mapped")
    expect(firstMapped.boxes[0].y).toBeCloseTo(0.12, 2)
  })

  it("falls back to quote_only without guessing when repeated phrases are ambiguous or word boxes are missing", () => {
    const wordBoxes: PageWordBox[] = [
      ...lineWordBoxes(["Core", "inflation", "eased."], 0.15),
      ...lineWordBoxes(["Core", "inflation", "eased."], 0.55),
    ]

    const ambiguous = mapQuoteToWordBoxes({
      quote: "Core inflation eased.",
      spanText: "Core inflation eased.",
      localNormStart: 0,
      localNormEnd: 21,
      origStart: null,
      origEnd: null,
      rawPageText: null,
      wordBoxes,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(ambiguous.status).toBe("quote_only")
    expect(ambiguous.boxes).toEqual([])
    expect(ambiguous.reason).toBe("ambiguous_match")

    const missing = mapQuoteToWordBoxes({
      quote: "Core inflation eased.",
      spanText: "Core inflation eased.",
      localNormStart: 0,
      localNormEnd: 21,
      origStart: 0,
      origEnd: 21,
      rawPageText: "Core inflation eased.",
      wordBoxes: null,
      pageMeta: { widthPt: 612, heightPt: 792, rotation: 0 },
    })
    expect(missing.status).toBe("quote_only")
    expect(missing.boxes).toEqual([])
    expect(missing.reason).toBe("missing_word_boxes")
  })

  it("verifies rotation and dimensions or fails safely to quote_only", () => {
    const words = lineWordBoxes(["Rotated", "inflation", "note."], 0.25)

    const validRotated = mapQuoteToWordBoxes({
      quote: "Rotated inflation note.",
      spanText: "Rotated inflation note.",
      localNormStart: 0,
      localNormEnd: 23,
      origStart: 0,
      origEnd: 23,
      rawPageText: "Rotated inflation note.",
      wordBoxes: words,
      pageMeta: {
        widthPt: 792,
        heightPt: 612,
        rotation: 90,
        bboxPageDimensions: { widthPt: 792, heightPt: 612 },
      },
    })
    expect(validRotated.status).toBe("mapped")
    expect(validRotated.rotation).toBe(90)
    expect(validRotated.boxes).toHaveLength(1)

    const missingDims = mapQuoteToWordBoxes({
      quote: "Rotated inflation note.",
      spanText: "Rotated inflation note.",
      localNormStart: 0,
      localNormEnd: 23,
      origStart: 0,
      origEnd: 23,
      rawPageText: "Rotated inflation note.",
      wordBoxes: words,
      pageMeta: { widthPt: null, heightPt: null, rotation: 90 },
    })
    expect(missingDims.status).toBe("quote_only")
    expect(missingDims.reason).toBe("missing_dimensions")

    const aspectMismatch = mapQuoteToWordBoxes({
      quote: "Rotated inflation note.",
      spanText: "Rotated inflation note.",
      localNormStart: 0,
      localNormEnd: 23,
      origStart: 0,
      origEnd: 23,
      rawPageText: "Rotated inflation note.",
      wordBoxes: words,
      pageMeta: {
        widthPt: 792,
        heightPt: 612,
        rotation: 90,
        bboxPageDimensions: { widthPt: 612, heightPt: 792 },
      },
    })
    expect(aspectMismatch.status).toBe("quote_only")
    expect(aspectMismatch.reason).toBe("unsupported_rotation")
  })
})
