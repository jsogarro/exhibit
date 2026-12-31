import type { Id } from "../../domain/ids"
import type { SqlDbLike } from "./types"

export function inPlaceholders(items: readonly string[]): string {
  return items.map(() => "?").join(", ")
}

export function redactJobsAndEvents(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly needles: readonly string[]
}): void {
  const { db, workspaceId, documentId, needles } = params
  if (needles.length === 0) return
  const redactedJson = JSON.stringify({ code: "redacted", ids: [documentId] })
  const jobConds = needles
    .map(
      () =>
        "(instr(payload_json, ?) > 0 or instr(coalesce(result_json, ''), ?) > 0 or instr(coalesce(error_json, ''), ?) > 0)",
    )
    .join(" or ")
  db.prepare(
    `update job
     set payload_json = ?,
         result_json = case when result_json is not null then ? else null end,
         error_json = case when error_json is not null then ? else null end
     where workspace_id = ? and (${jobConds})`,
  ).run(redactedJson, redactedJson, redactedJson, workspaceId, ...needles.flatMap((n) => [n, n, n]))

  const evtConds = needles.map(() => "instr(detail_json, ?) > 0").join(" or ")
  db.prepare(`update job_event set detail_json = ? where workspace_id = ? and (${evtConds})`).run(
    redactedJson,
    workspaceId,
    ...needles,
  )
}

export function redactIdempotencyResponses(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly needles: readonly string[]
}): void {
  const { db, workspaceId, documentId, needles } = params
  if (needles.length === 0) return
  const redactedJson = JSON.stringify({ code: "redacted", ids: [documentId] })
  const conds = needles.map(() => "instr(coalesce(response_json, ''), ?) > 0").join(" or ")
  db.prepare(
    `update idempotency_key
     set response_json = ?
     where workspace_id = ? and response_json is not null and (${conds})`,
  ).run(redactedJson, workspaceId, ...needles)
}

function addIfNonNull<T>(set: Set<T>, val: T | null): void {
  if (val !== null) set.add(val)
}

function addVersionAndPageBlobs(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly versionIds: readonly Id<"dv">[]
  readonly hashes: Set<string>
  readonly artifactIds: Set<Id<"art">>
}): void {
  const { db, workspaceId, versionIds, hashes, artifactIds } = params
  const vPh = inPlaceholders(versionIds)
  for (const r of db
    .prepare(`select pdf_sha256, manifest_sha256 from document_version where workspace_id = ? and id in (${vPh})`)
    .all(workspaceId, ...versionIds) as { pdf_sha256: string; manifest_sha256: string | null }[]) {
    hashes.add(r.pdf_sha256)
    addIfNonNull(hashes, r.manifest_sha256)
  }
  for (const r of db
    .prepare(`select image_sha256, text_sha256, artifact_id from page where workspace_id = ? and document_version_id in (${vPh})`)
    .all(workspaceId, ...versionIds) as { image_sha256: string | null; text_sha256: string | null; artifact_id: Id<"art"> | null }[]) {
    addIfNonNull(hashes, r.image_sha256)
    addIfNonNull(hashes, r.text_sha256)
    addIfNonNull(artifactIds, r.artifact_id)
  }
  for (const r of db
    .prepare(`select crop_sha256 from item_version where workspace_id = ? and document_version_id in (${vPh}) and crop_sha256 is not null`)
    .all(workspaceId, ...versionIds) as { crop_sha256: string }[]) {
    hashes.add(r.crop_sha256)
  }
  for (const r of db
    .prepare(`select sha256 from asset where workspace_id = ? and document_version_id in (${vPh})`)
    .all(workspaceId, ...versionIds) as { sha256: string }[]) {
    hashes.add(r.sha256)
  }
}

export function collectBlobHashesForDocument(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly versionIds: readonly Id<"dv">[]
  readonly itemVersionIds: readonly Id<"itv">[]
}): { readonly hashes: readonly string[]; readonly artifactIds: readonly Id<"art">[] } {
  const { db, workspaceId, versionIds, itemVersionIds } = params
  const hashes = new Set<string>()
  const artifactIds = new Set<Id<"art">>()
  if (versionIds.length === 0) return { hashes: [], artifactIds: [] }

  addVersionAndPageBlobs({ db, workspaceId, versionIds, hashes, artifactIds })

  if (artifactIds.size > 0) {
    const artList = Array.from(artifactIds)
    for (const r of db
      .prepare(`select blob_sha256, response_sha256 from extraction_artifact where workspace_id = ? and id in (${inPlaceholders(artList)})`)
      .all(workspaceId, ...artList) as { blob_sha256: string; response_sha256: string | null }[]) {
      hashes.add(r.blob_sha256)
      if (r.response_sha256) hashes.add(r.response_sha256)
    }
  }
  if (itemVersionIds.length > 0) {
    for (const r of db
      .prepare(
        `select distinct rv.pdf_sha256 from report_source rs
         join report_version rv on rv.workspace_id = rs.workspace_id and rv.id = rs.report_version_id
         where rs.workspace_id = ? and rs.item_version_id in (${inPlaceholders(itemVersionIds)}) and rv.pdf_sha256 is not null`,
      )
      .all(workspaceId, ...itemVersionIds) as { pdf_sha256: string }[]) {
      hashes.add(r.pdf_sha256)
    }
  }
  return { hashes: Array.from(hashes), artifactIds: Array.from(artifactIds) }
}

function cleanupSingleFamily(db: SqlDbLike, workspaceId: Id<"ws">, famId: string): void {
  const fam = db
    .prepare("select created_by from chart_family where workspace_id = ? and id = ?")
    .get(workspaceId, famId) as { created_by: string } | undefined
  if (!fam) return
  const rem = db
    .prepare(
      `select iv.title from chart_family_member m
       join item_version iv on iv.workspace_id = m.workspace_id and iv.item_id = m.item_id and iv.status = 'live'
       where m.workspace_id = ? and m.family_id = ? order by iv.created_at desc limit 1`,
    )
    .get(workspaceId, famId) as { title: string } | undefined
  if (rem) {
    if (fam.created_by === "auto") {
      db.prepare("update chart_family set title = ? where workspace_id = ? and id = ?").run(rem.title, workspaceId, famId)
    }
    return
  }
  const keepCount = db
    .prepare(
      `select (select count(*) from collection_member cm where cm.workspace_id = ? and cm.family_id = ?) +
              (select count(*) from chart_family cf where cf.workspace_id = ? and cf.merged_into = ?) as c`,
    )
    .get(workspaceId, famId, workspaceId, famId) as { c: number }
  if (fam.created_by === "user" || keepCount.c > 0) {
    if (fam.created_by === "auto") {
      db.prepare("update chart_family set title = 'Removed chart' where workspace_id = ? and id = ?").run(workspaceId, famId)
    }
    return
  }
  db.prepare("delete from chart_family where workspace_id = ? and id = ?").run(workspaceId, famId)
}

export function cleanupOrphanFamiliesAndSeries(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly affectedFamilyIds: readonly string[]
  readonly docMeta: { readonly editionId: string | null; readonly seriesId: string | null; readonly publisherId: string | null }
}): void {
  const { db, workspaceId, affectedFamilyIds, docMeta } = params
  db.prepare(
    `delete from series_lineage where workspace_id = ?
     and not exists (select 1 from series_lineage_member m where m.workspace_id = series_lineage.workspace_id and m.lineage_id = series_lineage.id)`,
  ).run(workspaceId)
  for (const famId of affectedFamilyIds) cleanupSingleFamily(db, workspaceId, famId)

  if (docMeta.editionId) {
    db.prepare(
      `delete from edition where workspace_id = ? and id = ?
       and not exists (select 1 from document d where d.workspace_id = edition.workspace_id and d.edition_id = edition.id)
       and not exists (select 1 from chart_family_member m where m.workspace_id = edition.workspace_id and m.edition_id = edition.id)
       and not exists (select 1 from series_lineage_member m where m.workspace_id = edition.workspace_id and m.edition_id = edition.id)
       and not exists (select 1 from series_change sc where sc.workspace_id = edition.workspace_id and (sc.from_edition_id = edition.id or sc.to_edition_id = edition.id))`,
    ).run(workspaceId, docMeta.editionId)
  }
  if (docMeta.seriesId) {
    db.prepare(
      `delete from publication_series where workspace_id = ? and id = ? and detect_rules_json = '[]'
       and not exists (select 1 from document d where d.workspace_id = publication_series.workspace_id and d.series_id = publication_series.id)
       and not exists (select 1 from edition e where e.workspace_id = publication_series.workspace_id and e.series_id = publication_series.id)
       and not exists (select 1 from chart_family f where f.workspace_id = publication_series.workspace_id and f.series_id = publication_series.id)`,
    ).run(workspaceId, docMeta.seriesId)
  }
  if (docMeta.publisherId) {
    db.prepare(
      `delete from publisher where workspace_id = ? and id = ?
       and not exists (select 1 from document d where d.workspace_id = publisher.workspace_id and d.publisher_id = publisher.id)
       and not exists (select 1 from publication_series ps where ps.workspace_id = publisher.workspace_id and ps.publisher_id = publisher.id)`,
    ).run(workspaceId, docMeta.publisherId)
  }
}

export function nullAndRedactDependents(params: {
  readonly db: SqlDbLike
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly versionIds: readonly Id<"dv">[]
  readonly itemIds: readonly Id<"itm">[]
  readonly itemVersionIds: readonly Id<"itv">[]
}): void {
  const { db, workspaceId, documentId, versionIds, itemIds, itemVersionIds } = params
  db.prepare("update document set published_version_id = null where workspace_id = ? and id = ?").run(workspaceId, documentId)
  db.prepare("update inbox_item set duplicate_of_document_id = null where workspace_id = ? and duplicate_of_document_id = ?").run(workspaceId, documentId)
  if (itemIds.length > 0) {
    const iPh = inPlaceholders(itemIds)
    db.prepare(`update item set retired_in_version_id = null where workspace_id = ? and id in (${iPh})`).run(workspaceId, ...itemIds)
    db.prepare(`delete from collection_member where workspace_id = ? and item_id in (${iPh})`).run(workspaceId, ...itemIds)
    db.prepare(`update comment set item_version_id = null, anchor_json = null where workspace_id = ? and target_type = 'item' and target_id in (${iPh})`).run(workspaceId, ...itemIds)
    db.prepare(`update dashboard_tile set overrides_json = json_set(overrides_json, '$.inaccessible', json('true')) where workspace_id = ? and binding_type = 'item' and binding_id in (${iPh})`).run(workspaceId, ...itemIds)
    db.prepare(`update export set state = 'source_deleted', asset_id = null where workspace_id = ? and subject_type = 'item' and subject_id in (${iPh})`).run(workspaceId, ...itemIds)
  }
  if (itemVersionIds.length > 0) {
    const ivPh = inPlaceholders(itemVersionIds)
    db.prepare(`update item_version set continues_from_id = null where workspace_id = ? and (id in (${ivPh}) or continues_from_id in (${ivPh}))`).run(workspaceId, ...itemVersionIds, ...itemVersionIds)
    db.prepare(`update collection_member set pinned_item_version_id = null where workspace_id = ? and pinned_item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
    db.prepare(`update comment set item_version_id = null, anchor_json = null where workspace_id = ? and item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
    db.prepare(`update dashboard_tile set pinned_item_version_id = null, overrides_json = json_set(overrides_json, '$.inaccessible', json('true')) where workspace_id = ? and pinned_item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
    db.prepare(`update report_version set state = 'source_deleted', pdf_sha256 = null where workspace_id = ? and id in (select report_version_id from report_source where workspace_id = ? and item_version_id in (${ivPh}))`).run(workspaceId, workspaceId, ...itemVersionIds)
    db.prepare(`delete from report_source where workspace_id = ? and item_version_id in (${ivPh})`).run(workspaceId, ...itemVersionIds)
  }
  if (versionIds.length > 0) {
    const vPh = inPlaceholders(versionIds)
    db.prepare(`update export set state = 'source_deleted', asset_id = null where workspace_id = ? and asset_id in (select id from asset where workspace_id = ? and document_version_id in (${vPh}))`).run(workspaceId, workspaceId, ...versionIds)
    db.prepare(`update notification set alert_event_id = null, payload_json = '{"code":"redacted"}' where workspace_id = ? and alert_event_id in (select id from alert_event where workspace_id = ? and document_version_id in (${vPh}))`).run(workspaceId, workspaceId, ...versionIds)
  }
}
