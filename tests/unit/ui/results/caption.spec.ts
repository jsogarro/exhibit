import { afterEach, describe, expect, it } from "vitest"

import { RESULTS_STRINGS } from "../../../../ui/strings/results"

import { cardAltText, cardCaption, formatEdition, groupHeading } from "../../../../ui/results/caption"

const originalTz = process.env.TZ

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
})

describe("caption", () => {
  it("caption: pending ranking uses the R5 sentence and every degraded reason has reader-facing copy", () => {
    expect(RESULTS_STRINGS.keywordPending).toBe("Showing keyword matches. Better ranking in a moment.")
    expect(Object.keys(RESULTS_STRINGS.degraded).toSorted()).toEqual(["index_building", "index_stale", "rerank_skipped", "semantic_unavailable", "timeout"])
  })
  it('caption: "2025-11" and "2025-11-01" read Nov 2025 under TZ=America/Los_Angeles and TZ=Asia/Tokyo', () => {
    for (const tz of ["America/Los_Angeles", "Asia/Tokyo", "UTC"]) {
      process.env.TZ = tz
      expect(formatEdition("2025-11"), tz).toBe("Nov 2025")
      expect(formatEdition("2025-11-01"), tz).toBe("Nov 2025")
      expect(formatEdition("2025-01-01"), tz).toBe("Jan 2025")
      expect(formatEdition("2025-12-31"), tz).toBe("Dec 2025")
    }
    expect(formatEdition(null)).toBeNull()
    expect(formatEdition("")).toBeNull()
    expect(formatEdition("Nov 2025")).toBeNull()
    expect(formatEdition("2025-13")).toBeNull()
  })

  it("caption: reads publisher series · Mon YYYY · p. n, and falls back to the document title when metadata is unset", () => {
    const full = {
      publisherName: "Fed",
      seriesName: "FSR",
      editionPeriod: "2025-11-01",
      documentTitle: "Financial Stability Report",
      pageNo: 12,
    }
    expect(cardCaption(full)).toBe("Fed FSR · Nov 2025 · p. 12")
    expect(cardCaption({ ...full, publisherName: null })).toBe("Financial Stability Report · p. 12")
    expect(cardCaption({ ...full, seriesName: null })).toBe("Financial Stability Report · p. 12")
    expect(cardCaption({ ...full, editionPeriod: null })).toBe("Financial Stability Report · p. 12")
  })

  it("caption: alt text and group headings carry title, kind, report, edition and page", () => {
    const hit = {
      title: "Household debt",
      kind: "chart" as const,
      publisherName: "Fed",
      seriesName: "FSR",
      editionPeriod: "2025-11-01",
      documentTitle: "Financial Stability Report",
      pageNo: 12,
    }
    expect(cardAltText(hit)).toBe("Household debt, chart, Fed FSR Nov 2025, page 12")
    expect(cardAltText({ ...hit, publisherName: null })).toBe("Household debt, chart, Financial Stability Report, page 12")
    expect(
      groupHeading({
        publisherName: "Fed",
        seriesName: "FSR",
        editionPeriod: "2025-11-01",
        documentTitle: "Financial Stability Report",
        count: 6,
        kindWord: "chart",
      }),
    ).toBe("Fed FSR · Nov 2025 · 6 charts")
    expect(
      groupHeading({ publisherName: null, seriesName: null, editionPeriod: null, documentTitle: "Loose report", count: 1, kindWord: "chart" }),
    ).toBe("Loose report · 1 chart")
  })
})
