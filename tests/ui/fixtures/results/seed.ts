import { execFileSync } from "node:child_process"
import * as path from "node:path"

import type { Id } from "../../../../core/domain/ids"
import type { SeedContext } from "../base/seed"

export const RESULTS_FIXTURE = {
  query: "household debt",
  matches: 30,
  editions: ["2023-05", "2023-11", "2024-05", "2024-11", "2025-11"],
  filenameOnlyLocator: "xq-7731-final.pdf",
  tableTitle: "Household debt arrears by income band",
  unprintedTitle: "Household debt service ratio, all sectors",
  total: 60,
} as const

interface DocSpec {
  readonly publisher: { readonly name: string; readonly slug: string }
  readonly series: { readonly name: string; readonly slug: string }
  readonly documentTitle: string
  readonly locator: string
  readonly period: string
  readonly items: readonly ItemSpec[]
}

interface ItemSpec {
  readonly title: string
  readonly kind: "chart" | "table"
  readonly titlePrinted: boolean
  readonly summary: string
}

const TOPICS = ["by age group", "by income band", "to GDP", "service ratio", "mortgage share", "credit card share"] as const

function fsrDoc(period: string, index: number): DocSpec {
  const items: ItemSpec[] = TOPICS.map((topic) => ({
    title: `Household debt ${topic}`,
    kind: "chart",
    titlePrinted: true,
    summary: `Household debt ${topic} in the ${period} edition.`,
  }))
  if (index === 2) {
    items[1] = { title: RESULTS_FIXTURE.tableTitle, kind: "table", titlePrinted: true, summary: "Household debt arrears by income band, table." }
  }
  if (index === 4) {
    items[3] = { title: RESULTS_FIXTURE.unprintedTitle, kind: "chart", titlePrinted: false, summary: "Household debt service ratio, derived title." }
  }
  return {
    publisher: { name: "Fed", slug: "fed" },
    series: { name: "FSR", slug: "fsr" },
    documentTitle: "Financial Stability Report",
    locator: index === 2 ? RESULTS_FIXTURE.filenameOnlyLocator : `results/fsr-${period}.pdf`,
    period: `${period}-01`,
    items,
  }
}

function boeDoc(period: string, index: number): DocSpec {
  return {
    publisher: { name: "BoE", slug: "boe" },
    series: { name: "Credit Conditions", slug: "credit-conditions" },
    documentTitle: "Credit Conditions Review",
    locator: `results/boe-${period}.pdf`,
    period: `${period}-01`,
    items: Array.from({ length: 15 }, (_, i) => ({
      title: `Mortgage lending outlook ${String(index * 15 + i + 1)}`,
      kind: "chart" as const,
      titlePrinted: true,
      summary: `Mortgage lending outlook ${String(i + 1)} for ${period}.`,
    })),
  }
}

export function resultsDocs(): readonly DocSpec[] {
  return [
    ...RESULTS_FIXTURE.editions.map((period, index) => fsrDoc(period, index)),
    boeDoc("2024-11", 0),
    boeDoc("2025-11", 1),
  ]
}

function insertDoc(ctx: SeedContext, sourceId: Id<"src">, spec: DocSpec): void {
  const { db, workspaceId, userId, nowIso, idGen } = ctx
  const existingPub = db.prepare("select id from publisher where workspace_id = ? and slug = ?").get(workspaceId, spec.publisher.slug) as { readonly id: Id<"pub"> } | undefined
  const publisherId = existingPub?.id ?? idGen.next("pub")
  if (!existingPub) db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, ?, ?)").run(workspaceId, publisherId, spec.publisher.name, spec.publisher.slug)

  const existingSeries = db.prepare("select id from publication_series where workspace_id = ? and slug = ?").get(workspaceId, spec.series.slug) as { readonly id: Id<"pser"> } | undefined
  const seriesId = existingSeries?.id ?? idGen.next("pser")
  if (!existingSeries) {
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug, cadence, detect_rules_json) values (?, ?, ?, ?, ?, 'semiannual', '[]')").run(workspaceId, seriesId, publisherId, spec.series.name, spec.series.slug)
  }

  const editionId = idGen.next("edn")
  db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, ?, ?, ?)").run(workspaceId, editionId, seriesId, spec.period.slice(0, 7), spec.period, spec.period)

  const documentId = idGen.next("doc")
  const versionId = idGen.next("dv")
  db.prepare(
    `insert into document (workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id, metadata_source, published_version_id, created_by, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, 'user', null, ?, ?)`,
  ).run(workspaceId, documentId, sourceId, spec.locator, spec.documentTitle, publisherId, seriesId, editionId, userId, nowIso)
  const seq = (db.prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?").get(workspaceId) as { readonly s: number }).s
  const sha = `sha256-${versionId}`
  db.prepare("insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 1024, 'application/pdf', ?, ?)").run(workspaceId, sha, `blobs/${sha}.pdf`, nowIso)
  db.prepare(
    `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_by, created_at, published_at)
     values (?, ?, ?, 1, ?, 1024, ?, 'published', ?, ?, ?, ?)`,
  ).run(workspaceId, versionId, documentId, sha, spec.items.length, seq, userId, nowIso, nowIso)
  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(versionId, workspaceId, documentId)

  spec.items.forEach((item, i) => {
    const itemId = idGen.next("itm")
    const itemVersionId = idGen.next("itv")
    db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(workspaceId, itemId, documentId, item.kind, nowIso)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, rotation, has_text, status, items_dropped, warnings_json) values (?, ?, ?, 0, 1, 'ok', 0, '[]')").run(workspaceId, versionId, i + 1)
    db.prepare(
      `insert into item_version (
         workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, caption, summary,
         bbox_x, bbox_y, bbox_w, bbox_h, crop_is_page_fallback, search_text, flags_json, extraction_method, extraction_status,
         injection_suspect, status, created_at
       ) values (?, ?, ?, ?, ?, 1, ?, ?, ?, null, ?, 0.1, 0.1, 0.8, 0.4, 0, ?, '{}', 'fixture', 'complete', 0, 'live', ?)`,
    ).run(workspaceId, itemVersionId, itemId, versionId, i + 1, item.kind, item.title, item.titlePrinted ? 1 : 0, item.summary, `${item.title} ${item.summary}`, nowIso)
    db.prepare(
      `insert into corpus_stats (workspace_id, documents, charts, tables, updated_at) values (?, 0, ?, ?, ?)
       on conflict (workspace_id) do update set charts = charts + excluded.charts, tables = tables + excluded.tables, updated_at = excluded.updated_at`,
    ).run(workspaceId, item.kind === "chart" ? 1 : 0, item.kind === "table" ? 1 : 0, nowIso)
  })
  db.prepare("update corpus_stats set documents = documents + 1 where workspace_id = ?").run(workspaceId)
}

// The harness applies every area seed to its shared default root; this one only seeds an otherwise empty root
// (freshRoot({ seeds: ["results"] })), so other areas' counts are unaffected.
export function seed(ctx: SeedContext): void {
  const existing = ctx.db.prepare("select count(*) as n from document").get() as { readonly n: number }
  if (existing.n > 0) return
  const sourceId = ctx.idGen.next("src")
  ctx.db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'local_folder', 'results-fixture', '{}', 'active', ?, ?)").run(ctx.workspaceId, sourceId, ctx.userId, ctx.nowIso)
  for (const doc of resultsDocs()) insertDoc(ctx, sourceId, doc)

  // Search reads a separate index, so build it through the real indexing service in a child process the seed can wait for.
  const dataRoot = path.dirname(ctx.db.name)
  execFileSync(path.join(process.cwd(), "node_modules/.bin/tsx"), [path.join(process.cwd(), "tests/ui/fixtures/results/build-index.ts"), dataRoot, ctx.workspaceId, ctx.userId], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  })
}
