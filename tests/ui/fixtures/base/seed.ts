import type BetterSqlite3 from "better-sqlite3"

import type { Id, IdGen } from "../../../../core/domain/ids"

export const BANNED_COPY_STRINGS = [
  "verified",
  "turbopuffer",
  "sqlite-vec",
  "FTS5",
  "BM25",
  "hybrid",
  "Rank ",
  "Code check",
  "exhibit panel",
] as const

export const HOSTILE_STRINGS = {
  title: 'Household Credit <img src=x onerror="alert(1)"> \u202EOverview',
  seriesName: 'Stability <script>alert("xss")</script> Series',
  caption: "Source note javascript:alert(1) \u202Echart",
  commentBody: '<img onerror="alert(1)" src=//evil> javascript:void(0) note',
  collectionName: 'Board <script>x</script> \u202EWatchlist',
  askSentence: 'Credit grew 4.2% <img onerror=1> [click](javascript:alert(1)).',
} as const

export function assertNoBannedStrings(label: string, values: readonly string[]): void {
  for (const val of values) {
    const lower = val.toLowerCase()
    for (const banned of BANNED_COPY_STRINGS) {
      if (lower.includes(banned.toLowerCase())) {
        throw new Error(`Fixture "${label}" contains banned string "${banned}": ${val}`)
      }
    }
  }
}

export interface SeedContext {
  readonly db: BetterSqlite3.Database
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
  readonly nowIso: string
  readonly idGen: IdGen
}

export interface PublishedFixtureInput {
  readonly sourceName: string
  readonly sourceLocator: string
  readonly documentTitle: string
  readonly publisherName: string
  readonly publisherSlug: string
  readonly seriesName: string
  readonly seriesSlug: string
  readonly editionLabel: string
  readonly periodDate: string
  readonly itemTitle: string
  readonly itemSummary: string
  readonly itemCaption?: string
  readonly kind?: "chart" | "table"
}

function ensureTaxonomy(ctx: SeedContext, input: PublishedFixtureInput): {
  readonly sourceId: Id<"src">
  readonly publisherId: Id<"pub">
  readonly seriesId: Id<"pser">
  readonly editionId: Id<"edn">
} {
  const { db, workspaceId, userId, nowIso, idGen } = ctx
  const existingSource = db.prepare("select id from source where workspace_id = ? and name = ?").get(workspaceId, input.sourceName) as { readonly id: Id<"src"> } | undefined
  const sourceId = existingSource?.id ?? idGen.next("src")
  if (!existingSource) {
    db.prepare("insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'local_folder', ?, '{}', 'active', ?, ?)").run(workspaceId, sourceId, input.sourceName, userId, nowIso)
  }

  const existingPub = db.prepare("select id from publisher where workspace_id = ? and slug = ?").get(workspaceId, input.publisherSlug) as { readonly id: Id<"pub"> } | undefined
  const publisherId = existingPub?.id ?? idGen.next("pub")
  if (!existingPub) {
    db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, ?, ?)").run(workspaceId, publisherId, input.publisherName, input.publisherSlug)
  }

  const existingSeries = db.prepare("select id from publication_series where workspace_id = ? and slug = ?").get(workspaceId, input.seriesSlug) as { readonly id: Id<"pser"> } | undefined
  const seriesId = existingSeries?.id ?? idGen.next("pser")
  if (!existingSeries) {
    db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug, cadence, detect_rules_json) values (?, ?, ?, ?, ?, 'semiannual', '[]')").run(workspaceId, seriesId, publisherId, input.seriesName, input.seriesSlug)
  }

  const existingEdition = db.prepare("select id from edition where workspace_id = ? and series_id = ? and label = ?").get(workspaceId, seriesId, input.editionLabel) as { readonly id: Id<"edn"> } | undefined
  const editionId = existingEdition?.id ?? idGen.next("edn")
  if (!existingEdition) {
    db.prepare("insert into edition (workspace_id, id, series_id, label, period_date, published_date) values (?, ?, ?, ?, ?, ?)").run(workspaceId, editionId, seriesId, input.editionLabel, input.periodDate, input.periodDate)
  }

  return { sourceId, publisherId, seriesId, editionId }
}

function insertDocAndVersion(
  ctx: SeedContext,
  input: PublishedFixtureInput,
  tax: { readonly sourceId: Id<"src">; readonly publisherId: Id<"pub">; readonly seriesId: Id<"pser">; readonly editionId: Id<"edn"> },
): { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> } {
  const { db, workspaceId, userId, nowIso, idGen } = ctx
  const documentId = idGen.next("doc")
  const versionId = idGen.next("dv")

  db.prepare(
    `insert into document (
       workspace_id, id, source_id, locator, title, publisher_id, series_id, edition_id,
       metadata_source, published_version_id, created_by, created_at
     ) values (?, ?, ?, ?, ?, ?, ?, ?, 'user', null, ?, ?)`,
  ).run(
    workspaceId,
    documentId,
    tax.sourceId,
    input.sourceLocator,
    input.documentTitle,
    tax.publisherId,
    tax.seriesId,
    tax.editionId,
    userId,
    nowIso,
  )

  const nextSeq = (
    db
      .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
      .get(workspaceId) as { readonly s: number }
  ).s
  const pdfSha = `sha256-${versionId}`

  db.prepare(
    `insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at)
     values (?, ?, 1024, 'application/pdf', ?, ?)`,
  ).run(workspaceId, pdfSha, `blobs/${pdfSha}.pdf`, nowIso)

  db.prepare(
    `insert into document_version (
       workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count,
       state, publish_seq, created_by, created_at, published_at
     ) values (?, ?, ?, 1, ?, 1024, 10, 'published', ?, ?, ?, ?)`,
  ).run(workspaceId, versionId, documentId, pdfSha, nextSeq, userId, nowIso, nowIso)

  db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(
    versionId,
    workspaceId,
    documentId,
  )
  return { documentId, versionId }
}

function insertPageAndItem(
  ctx: SeedContext,
  input: PublishedFixtureInput,
  ids: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> },
): { readonly itemId: Id<"itm">; readonly itemVersionId: Id<"itv"> } {
  const { db, workspaceId, nowIso, idGen } = ctx
  const itemId = idGen.next("itm")
  const itemVersionId = idGen.next("itv")
  const kind = input.kind ?? "chart"

  db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, ?, ?)").run(
    workspaceId,
    itemId,
    ids.documentId,
    kind,
    nowIso,
  )
  db.prepare(
    `insert into page (workspace_id, document_version_id, page_no, rotation, has_text, status, items_dropped, warnings_json)
     values (?, ?, 1, 0, 1, 'ok', 0, '[]')`,
  ).run(workspaceId, ids.versionId)

  db.prepare(
    `insert into item_version (
       workspace_id, id, item_id, document_version_id, page_no, ordinal, kind,
       title, title_printed, caption, summary, bbox_x, bbox_y, bbox_w, bbox_h,
       crop_is_page_fallback, search_text, flags_json, extraction_method, extraction_status,
       injection_suspect, status, created_at
     ) values (?, ?, ?, ?, 1, 1, ?, ?, 1, ?, ?, 0.1, 0.1, 0.8, 0.4, 0, ?, '{}', 'fixture', 'complete', 0, 'live', ?)`,
  ).run(
    workspaceId,
    itemVersionId,
    itemId,
    ids.versionId,
    kind,
    input.itemTitle,
    input.itemCaption ?? null,
    input.itemSummary,
    `${input.itemTitle} ${input.itemSummary}`,
    nowIso,
  )

  db.prepare(
    `insert into corpus_stats (workspace_id, documents, charts, tables, updated_at)
     values (?, 1, ?, ?, ?)
     on conflict (workspace_id) do update set
       documents = documents + 1,
       charts = charts + excluded.charts,
       tables = tables + excluded.tables,
       updated_at = excluded.updated_at`,
  ).run(workspaceId, kind === "chart" ? 1 : 0, kind === "table" ? 1 : 0, nowIso)

  return { itemId, itemVersionId }
}

export function insertPublishedFixtureDocument(
  ctx: SeedContext,
  input: PublishedFixtureInput,
): { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly itemId: Id<"itm">; readonly itemVersionId: Id<"itv"> } {
  assertNoBannedStrings(input.documentTitle, [
    input.sourceName,
    input.documentTitle,
    input.publisherName,
    input.seriesName,
    input.editionLabel,
    input.itemTitle,
    input.itemSummary,
    input.itemCaption ?? "",
  ])
  const tax = ensureTaxonomy(ctx, input)
  const docIds = insertDocAndVersion(ctx, input, tax)
  const itemIds = insertPageAndItem(ctx, input, docIds)
  return { ...docIds, ...itemIds }
}

export function seed(ctx: SeedContext): void {
  insertPublishedFixtureDocument(ctx, {
    sourceName: "base-hostile-source",
    sourceLocator: "base/hostile-report.pdf",
    documentTitle: HOSTILE_STRINGS.title,
    publisherName: "Central Reserve",
    publisherSlug: "central-reserve",
    seriesName: HOSTILE_STRINGS.seriesName,
    seriesSlug: "stability-series",
    editionLabel: "Nov 2025",
    periodDate: "2025-11-01",
    itemTitle: HOSTILE_STRINGS.title,
    itemSummary: HOSTILE_STRINGS.askSentence,
    itemCaption: HOSTILE_STRINGS.caption,
  })
}
