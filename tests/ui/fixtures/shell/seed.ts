import { insertPublishedFixtureDocument, type SeedContext } from "../base/seed"

export const SHELL_FIXTURE_SENTINELS = {
  sourceName: "shell-watched-folder",
  documentTitles: ["Financial Stability Report 2025", "Global Credit Outlook 2025"] as const,
  itemTitles: ["Inflation-adjusted household debt", "Commercial real estate loan balances"] as const,
} as const

export function seedShellAreaA(ctx: SeedContext): void {
  insertPublishedFixtureDocument(ctx, {
    sourceName: "shell-a-folder",
    sourceLocator: "shell-a/report.pdf",
    documentTitle: "Shell A Report",
    publisherName: "Bank Alpha",
    publisherSlug: "bank-alpha",
    seriesName: "Alpha Review",
    seriesSlug: "alpha-review",
    editionLabel: "Nov 2025",
    periodDate: "2025-11-01",
    itemTitle: "Alpha credit trend",
    itemSummary: "Credit trend for Shell A fixture.",
  })
}

export function seedShellAreaB(ctx: SeedContext): void {
  insertPublishedFixtureDocument(ctx, {
    sourceName: "shell-b-folder",
    sourceLocator: "shell-b/report.pdf",
    documentTitle: "Shell B Report",
    publisherName: "Bank Beta",
    publisherSlug: "bank-beta",
    seriesName: "Beta Review",
    seriesSlug: "beta-review",
    editionLabel: "Oct 2025",
    periodDate: "2025-10-01",
    itemTitle: "Beta liquidity trend",
    itemSummary: "Liquidity trend for Shell B fixture.",
  })
}

export function seedShellAreaC(ctx: SeedContext): void {
  insertPublishedFixtureDocument(ctx, {
    sourceName: "shell-c-folder",
    sourceLocator: "shell-c/report.pdf",
    documentTitle: "Shell C Report",
    publisherName: "Bank Gamma",
    publisherSlug: "bank-gamma",
    seriesName: "Gamma Review",
    seriesSlug: "gamma-review",
    editionLabel: "Sep 2025",
    periodDate: "2025-09-01",
    itemTitle: "Gamma capital ratio",
    itemSummary: "Capital ratio for Shell C fixture.",
    kind: "table",
  })
}

export const NAMED_SHELL_SEEDS: Readonly<Record<string, (ctx: SeedContext) => void>> = {
  "shell-a": seedShellAreaA,
  "shell-b": seedShellAreaB,
  "shell-c": seedShellAreaC,
}

export function seed(ctx: SeedContext): void {
  insertPublishedFixtureDocument(ctx, {
    sourceName: SHELL_FIXTURE_SENTINELS.sourceName,
    sourceLocator: "shell/fsr-2025.pdf",
    documentTitle: SHELL_FIXTURE_SENTINELS.documentTitles[0],
    publisherName: "Federal Reserve",
    publisherSlug: "federal-reserve",
    seriesName: "Financial Stability Report",
    seriesSlug: "fed-fsr",
    editionLabel: "Nov 2025",
    periodDate: "2025-11-01",
    itemTitle: SHELL_FIXTURE_SENTINELS.itemTitles[0],
    itemSummary: "Household debt adjusted for inflation through November 2025.",
  })

  insertPublishedFixtureDocument(ctx, {
    sourceName: SHELL_FIXTURE_SENTINELS.sourceName,
    sourceLocator: "shell/credit-2025.pdf",
    documentTitle: SHELL_FIXTURE_SENTINELS.documentTitles[1],
    publisherName: "World Bank",
    publisherSlug: "world-bank",
    seriesName: "Global Credit Outlook",
    seriesSlug: "wb-credit",
    editionLabel: "Oct 2025",
    periodDate: "2025-10-01",
    itemTitle: SHELL_FIXTURE_SENTINELS.itemTitles[1],
    itemSummary: "Commercial real estate loan balances across major banks.",
    kind: "table",
  })

  seedShellAreaA(ctx)
  seedShellAreaB(ctx)
  seedShellAreaC(ctx)
}
