import { describe, expect, it } from "vitest"

import { buildDocumentGroups } from "../../../core/application/search/service"
import type { SearchHitDto } from "../../../core/application/search/types"
import type { Id } from "../../../core/domain/ids"

function makeHit(params: {
  readonly suffix: string
  readonly documentId: Id<"doc">
  readonly documentTitle: string
  readonly publisherName: string | null
  readonly seriesName: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly score: number
}): SearchHitDto {
  const itm = `itm_01J0000000000000000000${params.suffix}` as Id<"itm">
  const itv = `itv_01J0000000000000000000${params.suffix}` as Id<"itv">
  const dv = `dv_01J0000000000000000000${params.suffix}` as Id<"dv">
  return {
    itemId: itm,
    itemVersionId: itv,
    documentId: params.documentId,
    documentVersionId: dv,
    documentTitle: params.documentTitle,
    publisherName: params.publisherName,
    seriesName: params.seriesName,
    editionLabel: params.editionLabel,
    editionPeriod: params.editionPeriod,
    pageNo: 1,
    kind: "chart",
    title: `Chart ${params.suffix}`,
    caption: null,
    summary: "summary",
    score: params.score,
    matchedOn: ["title"],
    strength: "strong",
    indexState: "ready",
    citation: {
      documentId: params.documentId,
      documentVersionId: dv,
      itemVersionId: itv,
      pageNo: 1,
    },
  }
}

describe("search document groups", () => {
  it("AC-44: buildDocumentGroups attaches catalog metadata and sorts newest editionPeriod first with undated groups last and rank tie-break", () => {
    const docOld = "doc_01J00000000000000000000001" as Id<"doc">
    const docNullFirst = "doc_01J00000000000000000000002" as Id<"doc">
    const docNewHigh = "doc_01J00000000000000000000003" as Id<"doc">
    const docNewLow = "doc_01J00000000000000000000004" as Id<"doc">
    const docNullSecond = "doc_01J00000000000000000000005" as Id<"doc">

    const hits: SearchHitDto[] = [
      makeHit({
        suffix: "0001",
        documentId: docOld,
        documentTitle: "FSR May 2024",
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "May 2024",
        editionPeriod: "2024-05",
        score: 0.99,
      }),
      makeHit({
        suffix: "0002",
        documentId: docNullFirst,
        documentTitle: "Uncategorized Memo A",
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
        score: 0.95,
      }),
      makeHit({
        suffix: "0003",
        documentId: docNewHigh,
        documentTitle: "FSR Nov 2025",
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        score: 0.9,
      }),
      makeHit({
        suffix: "0004",
        documentId: docNewLow,
        documentTitle: "GFSR Nov 2025",
        publisherName: "IMF",
        seriesName: "Global Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        score: 0.8,
      }),
      makeHit({
        suffix: "0005",
        documentId: docNullSecond,
        documentTitle: "Uncategorized Memo B",
        publisherName: null,
        seriesName: null,
        editionLabel: null,
        editionPeriod: null,
        score: 0.7,
      }),
      makeHit({
        suffix: "0006",
        documentId: docNewHigh,
        documentTitle: "FSR Nov 2025",
        publisherName: "Federal Reserve",
        seriesName: "Financial Stability Report",
        editionLabel: "Nov 2025",
        editionPeriod: "2025-11",
        score: 0.65,
      }),
    ]

    const groups = buildDocumentGroups(hits)
    expect(groups.map((g) => g.documentId)).toEqual([
      docNewHigh,
      docNewLow,
      docOld,
      docNullFirst,
      docNullSecond,
    ])
    expect(groups[0]).toMatchObject({
      documentId: docNewHigh,
      documentTitle: "FSR Nov 2025",
      publisherName: "Federal Reserve",
      seriesName: "Financial Stability Report",
      editionLabel: "Nov 2025",
      editionPeriod: "2025-11",
    })
    expect(groups[0].hits).toHaveLength(2)
    expect(groups[1]).toMatchObject({
      documentId: docNewLow,
      publisherName: "IMF",
      seriesName: "Global Financial Stability Report",
      editionLabel: "Nov 2025",
      editionPeriod: "2025-11",
    })
    expect(groups[2]).toMatchObject({
      documentId: docOld,
      editionPeriod: "2024-05",
    })
    expect(groups[3]).toMatchObject({
      documentId: docNullFirst,
      documentTitle: "Uncategorized Memo A",
      publisherName: null,
      seriesName: null,
      editionLabel: null,
      editionPeriod: null,
    })
    expect(groups[4]).toMatchObject({
      documentId: docNullSecond,
      editionPeriod: null,
    })
  })
})
