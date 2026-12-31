import { createHash } from "node:crypto"

import { generateValidPdf } from "../../../fixtures/pdf-gen"
import type { SeedContext } from "../base/seed"
import { ensureUploadSource, insertFixtureJob, insertSourcesDocument, type SeedDocOptions } from "./helpers"

export const SOURCES_DUPLICATE_PDF_TEXT = "Sources duplicate fixture seed"

export function buildDuplicateFixturePdf(): Uint8Array {
  return generateValidPdf({ pages: 1, text: SOURCES_DUPLICATE_PDF_TEXT })
}

export function duplicateFixturePdfSha256(): string {
  return createHash("sha256").update(buildDuplicateFixturePdf()).digest("hex")
}

export const SOURCES_FIXTURE_TITLES = {
  awaitingStart: "Central Bank Annual Economic Review 2025",
  queued: "Nordic Sovereign Bond Outlook Q4 2025",
  reading: "European Banking Stress Test 2025",
  needsReview: "Global Sovereign Debt Monitor 2025",
  searchable: "Pacific Trade Balance Report 2025",
  ready: "Quarterly Capital Markets Compendium 2025",
  readyWithSkipsFallback: "Regional Infrastructure Credit Survey 2025",
  readyWithSkipsWarning: "Alpine Credit Risk Assessment 2025",
  failed: "Municipal Bond Liquidity Brief 2025",
  rejected: "Corrupted Archive Scan 2025",
  extraStreaming: [
    "Baltic Treasury Review 2025",
    "Iberian Credit Outlook 2025",
    "Danube Liquidity Brief 2025",
    "Rhine Capital Markets 2025",
    "Thames Sovereign Review 2025",
  ] as const,
} as const

const AWAITING_ESTIMATE_JSON = JSON.stringify({
  pages: 183,
  calls: 190,
  costMicrosLow: 420_000,
  costMicrosHigh: 610_000,
  lowUsd: 0.42,
  highUsd: 0.61,
  densityVersion: "placeholder-v1",
  placeholder: true,
})

function buildCoreFixtures(sourceId: SeedDocOptions["sourceId"]): readonly SeedDocOptions[] {
  return [
    { sourceId, locator: "sources/awaiting-start.pdf", title: SOURCES_FIXTURE_TITLES.awaitingStart, versionState: "received", pageCount: 183, inboxState: "needs_approval", estimateJson: AWAITING_ESTIMATE_JSON },
    { sourceId, locator: "sources/queued.pdf", title: SOURCES_FIXTURE_TITLES.queued, versionState: "queued", pageCount: 40 },
    { sourceId, locator: "sources/needs-review.pdf", title: SOURCES_FIXTURE_TITLES.needsReview, versionState: "staged", pageCount: 64, publishBlockersJson: JSON.stringify(["budget_exceeded"]), budgetMicros: 1_500_000 },
    { sourceId, locator: "sources/searchable.pdf", title: SOURCES_FIXTURE_TITLES.searchable, versionState: "published", pageCount: 28, indexState: { keyword: "ready", vector: "pending" } },
    { sourceId, locator: "sources/ready-compendium.pdf", title: SOURCES_FIXTURE_TITLES.ready, versionState: "published", pageCount: 1, pdfSha256: duplicateFixturePdfSha256(), indexState: { keyword: "ready", vector: "ready" }, includeSupersededVersion: true },
    { sourceId, locator: "sources/skips-fallback.pdf", title: SOURCES_FIXTURE_TITLES.readyWithSkipsFallback, versionState: "published", pageCount: 50, skippedPageNo: 12, indexState: { keyword: "ready", vector: "ready" } },
    { sourceId, locator: "sources/failed.pdf", title: SOURCES_FIXTURE_TITLES.failed, versionState: "failed", pageCount: 24 },
    { sourceId, locator: "sources/rejected.pdf", title: SOURCES_FIXTURE_TITLES.rejected, versionState: "rejected", pageCount: 0 },
  ]
}

export function seed(ctx: SeedContext): void {
  const sourceId = ensureUploadSource(ctx)
  for (const fixture of buildCoreFixtures(sourceId)) {
    insertSourcesDocument(ctx, fixture)
  }

  const reading = insertSourcesDocument(ctx, {
    sourceId, locator: "sources/reading-primary.pdf", title: SOURCES_FIXTURE_TITLES.reading, versionState: "extracting", pageCount: 50,
  })
  insertFixtureJob(ctx, { ...reading, state: "queued", key: "sources-fixture-reading-primary" })

  const skipsWarn = insertSourcesDocument(ctx, {
    sourceId, locator: "sources/skips-warning.pdf", title: SOURCES_FIXTURE_TITLES.readyWithSkipsWarning, versionState: "published", pageCount: 50, skippedPageNo: 47, indexState: { keyword: "ready", vector: "ready" },
  })
  insertFixtureJob(ctx, {
    ...skipsWarn, state: "succeeded", key: "sources-fixture-skips-warning",
    events: [{ stage: "job.warning", detail: { page: 47, code: "page_refused" } }],
  })

  SOURCES_FIXTURE_TITLES.extraStreaming.forEach((title, idx) => {
    const doc = insertSourcesDocument(ctx, {
      sourceId, locator: `sources/reading-extra-${String(idx + 1)}.pdf`, title, versionState: "extracting", pageCount: 20,
    })
    insertFixtureJob(ctx, { ...doc, state: "queued", key: `sources-fixture-reading-extra-${String(idx + 1)}` })
  })
}
