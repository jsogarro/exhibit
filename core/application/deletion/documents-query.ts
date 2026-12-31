import { createHash } from "node:crypto"

import type { PageStatus } from "../../domain/canonical/page.schema"
import type { Id } from "../../domain/ids"
import { deriveDisplayState, type DisplayState, type InboxState } from "../../domain/publish/display-state"
import type { VersionState } from "../../domain/publish/state-machine"
import type { SqlDbLike } from "./types"

export interface DocumentEstimateView {
  readonly pages: number
  readonly modelCalls?: number
  readonly calls?: number
  readonly costMicrosLow: number
  readonly costMicrosHigh: number
}

export interface DocumentSummaryView {
  readonly id: Id<"doc">
  readonly sourceId: Id<"src">
  readonly locator: string
  readonly title: string | null
  readonly publisherId: Id<"pub"> | null
  readonly publisherName: string | null
  readonly seriesId: Id<"pser"> | null
  readonly seriesName: string | null
  readonly editionId: Id<"edn"> | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly publishedVersionId: Id<"dv"> | null
  readonly itemCount: number
  readonly displayState: DisplayState | "awaiting_start"
  readonly estimate: DocumentEstimateView | null
  readonly createdAt: string
  readonly deletedAt: string | null
  readonly purgeAt: string | null
  readonly etag: string
}

export interface RawDocRow {
  readonly id: Id<"doc">
  readonly source_id: Id<"src">
  readonly locator: string
  readonly title: string | null
  readonly publisher_id: Id<"pub"> | null
  readonly series_id: Id<"pser"> | null
  readonly edition_id: Id<"edn"> | null
  readonly published_version_id: Id<"dv"> | null
  readonly created_at: string
  readonly deleted_at: string | null
  readonly publisher_name: string | null
  readonly series_name: string | null
  readonly edition_label: string | null
  readonly edition_period: string | null
  readonly item_count: number
}

export function computeDocumentEtag(
  row: Omit<RawDocRow, "publisher_name" | "series_name" | "edition_label" | "edition_period" | "item_count">,
): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.locator,
        row.title,
        row.publisher_id,
        row.series_id,
        row.edition_id,
        row.published_version_id,
        row.deleted_at,
      ]),
    )
    .digest("hex")
    .slice(0, 16)
  return `"${hash}"`
}

function parseEstimate(raw: string | null): DocumentEstimateView | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as DocumentEstimateView
  } catch {
    return null
  }
}

function resolveDisplayAndEstimate(
  db: SqlDbLike,
  workspaceId: Id<"ws">,
  docId: Id<"doc">,
): { readonly displayState: DisplayState | "awaiting_start"; readonly estimate: DocumentEstimateView | null } {
  const latestVer = db
    .prepare(
      `select id, state, publish_blockers_json from document_version
       where workspace_id = ? and document_id = ?
       order by version_no desc limit 1`,
    )
    .get(workspaceId, docId) as
    | { readonly id: Id<"dv">; readonly state: VersionState; readonly publish_blockers_json: string | null }
    | undefined
  if (!latestVer) return { displayState: "ready", estimate: null }

  const inbox = db
    .prepare(
      `select state, estimate_json from inbox_item
       where workspace_id = ? and document_version_id = ?
       order by created_at desc limit 1`,
    )
    .get(workspaceId, latestVer.id) as { readonly state: InboxState; readonly estimate_json: string | null } | undefined

  const pages = (
    db
      .prepare("select status from page where workspace_id = ? and document_version_id = ?")
      .all(workspaceId, latestVer.id) as { readonly status: PageStatus }[]
  ).map((p) => p.status)
  const idx = db
    .prepare(
      "select keyword_state, vector_state from index_state where workspace_id = ? and document_version_id = ? order by generation desc limit 1",
    )
    .get(workspaceId, latestVer.id) as
    | { readonly keyword_state: "pending" | "ready" | "failed"; readonly vector_state: "pending" | "ready" | "failed" | "disabled" }
    | undefined
  const displayState = deriveDisplayState({
    versionState: latestVer.state,
    inboxState: inbox?.state ?? null,
    pageStatuses: pages,
    hasBlockers: latestVer.publish_blockers_json !== null,
    indexState: idx ? { keywordState: idx.keyword_state, vectorState: idx.vector_state } : null,
  })
  const estimate =
    displayState === "awaiting_start" || displayState === "needs_review"
      ? parseEstimate(inbox?.estimate_json ?? null)
      : null
  return { displayState, estimate }
}

export function enrichDocumentRow(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly row: RawDocRow
  readonly trashDays: number
}): DocumentSummaryView {
  const { db, workspaceId, row, trashDays } = params
  const { displayState, estimate } = resolveDisplayAndEstimate(db, workspaceId, row.id)
  const purgeAt =
    row.deleted_at === null
      ? null
      : new Date(Date.parse(row.deleted_at) + trashDays * 86_400_000).toISOString()

  return {
    id: row.id,
    sourceId: row.source_id,
    locator: row.locator,
    title: row.title,
    publisherId: row.publisher_id,
    publisherName: row.publisher_name,
    seriesId: row.series_id,
    seriesName: row.series_name,
    editionId: row.edition_id,
    editionLabel: row.edition_label,
    editionPeriod: row.edition_period,
    publishedVersionId: row.published_version_id,
    itemCount: row.item_count,
    displayState,
    estimate,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
    purgeAt,
    etag: computeDocumentEtag(row),
  }
}
