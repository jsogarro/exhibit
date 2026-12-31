import { describe, expect, it } from "vitest"

import {
  buildDocumentMetadataText,
  cleanLocatorFilename,
} from "../../../core/domain/search/document-metadata"

describe("core/domain/search/document-metadata", () => {
  it("uses catalog publisher, series, edition label and period when present instead of locator filename", () => {
    const text = buildDocumentMetadataText({
      publisherName: "Northwind Bank",
      seriesName: "Macroeconomic Review",
      editionLabel: "Spring 2025",
      editionPeriod: "2025-04-01",
      documentTitle: "Quarterly Outlook",
      locator: "uploads/opaque-file-9999.pdf",
    })
    expect(text).toContain("Northwind Bank")
    expect(text).toContain("Macroeconomic Review")
    expect(text).toContain("Spring 2025")
    expect(text).toContain("2025-04-01")
    expect(text).toContain("april")
    expect(text).toContain("Quarterly Outlook")
    expect(text).not.toContain("opaque")
    expect(text).not.toContain("9999")

    // When editionLabel already contains the month name, do not duplicate it
    const withMonthInLabel = buildDocumentMetadataText({
      publisherName: "Northwind Bank",
      seriesName: "Macroeconomic Review",
      editionLabel: "June 2024",
      editionPeriod: "2024-06",
      locator: "ignored-name.pdf",
    })
    expect(withMonthInLabel.toLowerCase().match(/\bjune\b/g)).toHaveLength(1)
    expect(withMonthInLabel).not.toContain("ignored")
  })

  it("falls back to cleaned locator filename with year-adjacent month expansion when catalog metadata is absent", () => {
    expect(cleanLocatorFilename("acme-macro-review-2019-06.pdf")).toBe(
      "acme macro review 2019 06 june",
    )
    expect(cleanLocatorFilename("reports/2020/northwind_outlook_2020-01.PDF")).toBe(
      "northwind outlook 2020 01 january",
    )
    expect(cleanLocatorFilename("central-bank-stability-2023-05.pdf")).toBe(
      "central bank stability 2023 05 may",
    )
    expect(cleanLocatorFilename("central-bank-stability-2025-11.pdf")).toBe(
      "central bank stability 2025 11 november",
    )
    expect(cleanLocatorFilename("acme-holdings-2023.pdf")).toBe("acme holdings 2023")

    // Standalone numbers not paired with a 4-digit year must NOT expand to month names
    expect(cleanLocatorFilename("acme-review-2021-06-issue-2.pdf")).toBe(
      "acme review 2021 06 issue 2 june",
    )
    expect(cleanLocatorFilename("chapter-05-draft.pdf")).toBe("chapter 05 draft")
    expect(cleanLocatorFilename("")).toBe("")

    const fallback = buildDocumentMetadataText({
      locator: "nested/dir/acme-review-2022-12.pdf",
    })
    expect(fallback).toBe("acme review 2022 12 december")
  })

  it("expands configured aliases in document metadata while preserving original tokens", () => {
    const aliases = {
      mr: "Macroeconomic Review",
      fsr: "Financial Stability Report",
    }
    const expanded = buildDocumentMetadataText(
      { locator: "northwind-mr-2024-06.pdf" },
      aliases,
    )
    expect(expanded).toContain("northwind")
    expect(expanded).toContain("mr")
    expect(expanded).toContain("2024")
    expect(expanded).toContain("06")
    expect(expanded).toContain("june")
    expect(expanded).toContain("Macroeconomic Review")

    // Already-present expansion is not duplicated
    const alreadyExpanded = buildDocumentMetadataText(
      {
        publisherName: "Central Bank",
        seriesName: "Financial Stability Report",
        editionLabel: "May 2023",
      },
      aliases,
    )
    expect(alreadyExpanded).toBe("Central Bank Financial Stability Report May 2023")
  })
})
