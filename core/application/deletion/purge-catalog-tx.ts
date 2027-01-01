import type { Id } from "../../domain/ids"
import type { PurgeHookRegistry } from "./hooks"
import {
  cleanupOrphanFamiliesAndSeries,
  collectBlobHashesForDocument,
  inPlaceholders,
  nullAndRedactDependents,
  redactIdempotencyResponses,
  redactJobsAndEvents,
} from "./purge-catalog-helpers"
import { reconcileCorpusStatsInDb } from "./restore"
import type { SqlDbLike } from "./types"

export interface PurgeCatalogTxInput {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly tombstoneId: Id<"tmb">
  readonly nowIso: string
  readonly deletedBy: string | null
  readonly hooks?: PurgeHookRegistry
  readonly enqueuePurgeCompactInTx?: (
    db: SqlDbLike,
    scope: {
      readonly workspaceId: Id<"ws">
      readonly actor: { readonly kind: "system"; readonly component: string }
      readonly requestId: string
    },
  ) => void
  readonly onInsidePurgeTxBeforeCommit?: () => void
}

export interface PurgeCatalogTxResult {
  readonly locator: string
  readonly pdfSha256: string | null
  readonly listedBlobHashes: readonly string[]
  readonly versionIds: readonly Id<"dv">[]
  readonly itemIds: readonly Id<"itm">[]
  readonly itemVersionIds: readonly Id<"itv">[]
}

function jsonEscapedInner(raw: string): string {
  return JSON.stringify(raw).slice(1, -1)
}

function collectCandidateNeedles(params: {
  readonly documentId: string
  readonly versionIds: readonly string[]
  readonly locator: string
  readonly pdfShas: readonly string[]
}): readonly string[] {
  const rawList = [params.documentId, ...params.versionIds, params.locator, ...params.pdfShas].filter(
    (s) => s.length > 0,
  )
  const out = new Set<string>()
  for (const val of rawList) {
    out.add(val)
    const esc = jsonEscapedInner(val)
    if (esc !== val) out.add(esc)
  }
  return Array.from(out)
}

function deleteItemVersionRows(db: SqlDbLike, workspaceId: Id<"ws">, itemVersionIds: readonly Id<"itv">[]): void {
  if (itemVersionIds.length === 0) return
  const ivPh = inPlaceholders(itemVersionIds)
  const seriesIds = (
    db
      .prepare(`select id from series where workspace_id = ? and item_version_id in (${ivPh})`)
      .all(workspaceId, ...itemVersionIds) as { id: string }[]
  ).map((r) => r.id)
  if (seriesIds.length > 0) {
    const sPh = inPlaceholders(seriesIds)
    db.prepare(`delete from series_lineage_member where workspace_id = ? and series_id in (${sPh})`).run(workspaceId, ...seriesIds)
    db.prepare(`delete from observation where workspace_id = ? and series_id in (${sPh})`).run(workspaceId, ...seriesIds)
    db.prepare(`delete from series where workspace_id = ? and id in (${sPh})`).run(workspaceId, ...seriesIds)
  }
  for (const tbl of ["chart_axis", "chart", "table_cell", "data_table", "correction", "legacy_map"]) {
    db.prepare(`delete from ${tbl} where workspace_id = ? and item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
  }
  db.prepare(`delete from item_match where workspace_id = ? and new_item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
  db.prepare(`delete from item_version where workspace_id = ? and id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
}

function deleteVersionChildren(db: SqlDbLike, workspaceId: Id<"ws">, versionIds: readonly Id<"dv">[]): void {
  if (versionIds.length === 0) return
  const vPh = inPlaceholders(versionIds)
  for (const [tbl, col] of [
    ["dashboard_proposal", "from_document_version_id"],
    ["alert_event", "document_version_id"],
    ["series_change", "document_version_id"],
    ["item_match", "document_version_id"],
  ] as const) {
    db.prepare(`delete from ${tbl} where workspace_id = ? and ${col} in (${vPh})`).run(workspaceId, ...versionIds)
  }
}

function deleteDocumentSubgraph(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly versionIds: readonly Id<"dv">[]
  readonly itemIds: readonly Id<"itm">[]
  readonly itemVersionIds: readonly Id<"itv">[]
  readonly artifactIds: readonly Id<"art">[]
}): void {
  const { db, workspaceId, documentId, versionIds, itemIds, itemVersionIds, artifactIds } = params
  if (itemIds.length > 0) {
    const iPh = inPlaceholders(itemIds)
    for (const tbl of ["user_view", "alert_event", "chart_family_member"]) {
      db.prepare(`delete from ${tbl} where workspace_id = ? and item_id in (${iPh})`).run(workspaceId, ...itemIds)
    }
  }
  deleteVersionChildren(db, workspaceId, versionIds)
  deleteItemVersionRows(db, workspaceId, itemVersionIds)
  if (itemIds.length > 0) {
    const iPh = inPlaceholders(itemIds)
    db.prepare(`delete from item_match where workspace_id = ? and candidate_item_id in (${iPh})`).run(workspaceId, ...itemIds)
    db.prepare(`delete from item where workspace_id = ? and id in (${iPh})`).run(workspaceId, ...itemIds)
  }
  if (versionIds.length > 0) {
    const vPh = inPlaceholders(versionIds)
    db.prepare(`delete from conversation_source where workspace_id = ? and (document_id = ? or document_version_id in (${vPh}))`).run(workspaceId, documentId, ...versionIds)
    for (const tbl of ["page", "asset", "index_state"]) {
      db.prepare(`delete from ${tbl} where workspace_id = ? and document_version_id in (${vPh})`).run(workspaceId, ...versionIds)
    }
    db.prepare(`delete from inbox_item where workspace_id = ? and (document_id = ? or document_version_id in (${vPh}))`).run(workspaceId, documentId, ...versionIds)
    db.prepare(`delete from document_version where workspace_id = ? and id in (${vPh})`).run(workspaceId, ...versionIds)
  } else {
    db.prepare("delete from conversation_source where workspace_id = ? and document_id = ?").run(workspaceId, documentId)
    db.prepare("delete from inbox_item where workspace_id = ? and document_id = ?").run(workspaceId, documentId)
  }
  // Delete extraction_artifact rows ONLY when no remaining page.artifact_id names them (V20)
  if (artifactIds.length > 0) {
    const aPh = inPlaceholders(artifactIds)
    db.prepare(
      `delete from extraction_artifact
       where workspace_id = ? and id in (${aPh})
         and not exists (
           select 1 from page p
           where p.workspace_id = extraction_artifact.workspace_id and p.artifact_id = extraction_artifact.id
         )`,
    ).run(workspaceId, ...artifactIds)
  }
  db.prepare("delete from document where workspace_id = ? and id = ?").run(workspaceId, documentId)
}

function loadDocumentPurgeScope(db: SqlDbLike, workspaceId: Id<"ws">, documentId: Id<"doc">) {
  const doc = db
    .prepare("select id, locator, publisher_id, series_id, edition_id from document where workspace_id = ? and id = ?")
    .get(workspaceId, documentId) as
    | { readonly id: Id<"doc">; readonly locator: string; readonly publisher_id: string | null; readonly series_id: string | null; readonly edition_id: string | null }
    | undefined
  if (!doc) return null
  const versionRows = db
    .prepare(
      "select id, pdf_sha256 from document_version where workspace_id = ? and document_id = ? order by version_no desc",
    )
    .all(workspaceId, documentId) as { readonly id: Id<"dv">; readonly pdf_sha256: string }[]
  const versionIds = versionRows.map((v) => v.id)
  const itemIds = (
    db.prepare("select id from item where workspace_id = ? and document_id = ?").all(workspaceId, documentId) as { readonly id: Id<"itm"> }[]
  ).map((r) => r.id)
  const itemVersionIds =
    versionIds.length > 0
      ? (
          db
            .prepare(`select id from item_version where workspace_id = ? and document_version_id in (${inPlaceholders(versionIds)})`)
            .all(workspaceId, ...versionIds) as { readonly id: Id<"itv"> }[]
        ).map((r) => r.id)
      : []
  const affectedFamilyIds =
    itemIds.length > 0
      ? (
          db
            .prepare(`select distinct family_id from chart_family_member where workspace_id = ? and item_id in (${inPlaceholders(itemIds)})`)
            .all(workspaceId, ...itemIds) as { readonly family_id: string }[]
        ).map((r) => r.family_id)
      : []
  return { doc, versionRows, versionIds, itemIds, itemVersionIds, affectedFamilyIds }
}

export async function executePurgeCatalogTx(
  input: PurgeCatalogTxInput,
): Promise<PurgeCatalogTxResult | null> {
  const { db, workspaceId, documentId, tombstoneId, nowIso, deletedBy } = input
  const loaded = loadDocumentPurgeScope(db, workspaceId, documentId)
  if (!loaded) return null

  const { doc, versionRows, versionIds, itemIds, itemVersionIds, affectedFamilyIds } = loaded
  const primaryPdfSha = versionRows[0]?.pdf_sha256 ?? null
  const { hashes, artifactIds } = collectBlobHashesForDocument({ db, workspaceId, versionIds, itemVersionIds })
  const needles = collectCandidateNeedles({ documentId, versionIds, locator: doc.locator, pdfShas: versionRows.map((v) => v.pdf_sha256) })

  nullAndRedactDependents({ db, workspaceId, documentId, versionIds, itemIds, itemVersionIds })
  redactJobsAndEvents({ db, workspaceId, documentId, needles })
  redactIdempotencyResponses({ db, workspaceId, documentId, needles })

  if (input.hooks) {
    await input.hooks.runAll({ workspaceId, documentId, versionIds, itemIds, itemVersionIds, nowIso, db })
  }

  deleteDocumentSubgraph({ db, workspaceId, documentId, versionIds, itemIds, itemVersionIds, artifactIds })
  cleanupOrphanFamiliesAndSeries({
    db,
    workspaceId,
    affectedFamilyIds,
    docMeta: { editionId: doc.edition_id, seriesId: doc.series_id, publisherId: doc.publisher_id },
  })
  reconcileCorpusStatsInDb(db, workspaceId, nowIso)

  db.prepare(
    `insert or ignore into tombstone (workspace_id, id, entity_type, entity_id, locator, sha256, compaction, compaction_deferrals, deleted_at, deleted_by)
     values (?, ?, 'document', ?, ?, ?, 'pending', 0, ?, ?)`,
  ).run(workspaceId, tombstoneId, documentId, doc.locator, primaryPdfSha, nowIso, deletedBy)
  const insTb = db.prepare("insert or ignore into tombstone_blob (workspace_id, tombstone_id, sha256) values (?, ?, ?)")
  for (const h of hashes) insTb.run(workspaceId, tombstoneId, h)

  // 5. If no tombstone_blob row was inserted, enqueue purge.compact inside this transaction (V3A-04, V4A-02)
  if (hashes.length === 0 && input.enqueuePurgeCompactInTx) {
    input.enqueuePurgeCompactInTx(db, {
      workspaceId,
      actor: { kind: "system", component: "deletion.purge" },
      requestId: tombstoneId,
    })
  }
  input.onInsidePurgeTxBeforeCommit?.()
  return { locator: doc.locator, pdfSha256: primaryPdfSha, listedBlobHashes: hashes, versionIds, itemIds, itemVersionIds }
}
