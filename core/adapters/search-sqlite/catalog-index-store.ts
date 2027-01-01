import type BetterSqlite3 from "better-sqlite3"

import type {
  IndexableItemRow,
  IndexCatalogStore,
  IndexGenerationRecord,
  IndexStateUpdate,
} from "../../application/index/types"
import type { Id } from "../../domain/ids"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import { listLivePagesFromCatalog, listVersionPagesFromCatalog } from "./catalog-page-queries"

export interface RawIndexableItem {
  readonly id: Id<"itv">
  readonly item_id: Id<"itm">
  readonly workspace_id: Id<"ws">
  readonly document_id: Id<"doc">
  readonly document_version_id: Id<"dv">
  readonly kind: "chart" | "table"
  readonly series_id: Id<"pser"> | null
  readonly publisher_id: Id<"pub"> | null
  readonly document_locator: string
  readonly document_title: string | null
  readonly publisher_name: string | null
  readonly series_name: string | null
  readonly edition_label: string | null
  readonly edition_period: string | null
  readonly title: string
  readonly caption: string | null
  readonly summary: string
  readonly search_text: string
  readonly page_text_sha256: string | null
  readonly bbox_x: number | null
  readonly bbox_y: number | null
  readonly bbox_w: number | null
  readonly bbox_h: number | null
}

export const INDEXABLE_SELECT = `
  select iv.id, iv.item_id, iv.workspace_id, dv.document_id, iv.document_version_id,
         iv.kind, d.series_id, d.publisher_id,
         d.locator as document_locator, d.title as document_title,
         pub.name as publisher_name, ps.name as series_name,
         e.label as edition_label, coalesce(e.period_date, e.published_date) as edition_period,
         iv.title, iv.caption, iv.summary, iv.search_text,
         p.text_sha256 as page_text_sha256,
         iv.bbox_x, iv.bbox_y, iv.bbox_w, iv.bbox_h
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
  left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no`

export function hydrateIndexableMetadata(db: BetterSqlite3.Database, row: RawIndexableItem): IndexableItemRow {
  const seriesRows = db.prepare("select name from series where workspace_id = ? and item_version_id = ? order by ordinal asc").all(row.workspace_id, row.id) as { readonly name: string }[]
  const axisRows = db.prepare("select label, unit from chart_axis where workspace_id = ? and item_version_id = ?").all(row.workspace_id, row.id) as { readonly label: string | null; readonly unit: string | null }[]
  const cellRows = db.prepare("select is_header, text from table_cell where workspace_id = ? and item_version_id = ? limit 200").all(row.workspace_id, row.id) as { readonly is_header: number; readonly text: string }[]
  const headers: string[] = []
  const cells: string[] = []
  for (const c of cellRows) (c.is_header === 1 ? headers : cells).push(c.text)
  const hasBbox = row.bbox_x !== null && row.bbox_y !== null && row.bbox_w !== null && row.bbox_h !== null
  return {
    itemVersionId: row.id, itemId: row.item_id, workspaceId: row.workspace_id,
    documentId: row.document_id, documentVersionId: row.document_version_id, kind: row.kind,
    ...(row.series_id ? { seriesId: row.series_id } : {}),
    ...(row.publisher_id ? { publisherId: row.publisher_id } : {}),
    ...(row.document_locator ? { documentLocator: row.document_locator } : {}),
    ...(row.document_title ? { documentTitle: row.document_title } : {}),
    ...(row.publisher_name ? { publisherName: row.publisher_name } : {}),
    ...(row.series_name ? { seriesName: row.series_name } : {}),
    ...(row.edition_label ? { editionLabel: row.edition_label } : {}),
    ...(row.edition_period ? { editionPeriod: row.edition_period } : {}),
    title: row.title, caption: row.caption ?? "",
    seriesNames: seriesRows.map((s) => s.name).join(" "),
    axisLabels: axisRows.flatMap((a) => [a.label ?? "", a.unit ?? ""]).filter(Boolean).join(" "),
    headers: headers.join(" "), cells: cells.join(" "),
    summary: row.summary, pageContext: "",
    ...(row.page_text_sha256 ? { pageTextSha256: row.page_text_sha256 } : {}),
    ...(hasBbox ? { bbox: { x: row.bbox_x, y: row.bbox_y, w: row.bbox_w, h: row.bbox_h } } : {}),
    searchText: row.search_text,
  }
}

export function reconcileCorpusStatsInCatalog(db: BetterSqlite3.Database, workspaceId: Id<"ws">, atIso: string): void {
  const docs = (db.prepare("select count(*) as n from document where workspace_id = ? and published_version_id is not null and deleted_at is null").get(workspaceId) as { readonly n: number }).n
  const countKind = (kind: "chart" | "table"): number =>
    (db.prepare(
      `select count(*) as n from item_version iv
       join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where iv.workspace_id = ? and iv.status = 'live' and iv.kind = ? and d.deleted_at is null`,
    ).get(workspaceId, kind) as { readonly n: number }).n
  db.prepare(
    `insert into corpus_stats (workspace_id, documents, charts, tables, updated_at)
     values (?, ?, ?, ?, ?)
     on conflict (workspace_id) do update set
       documents = excluded.documents, charts = excluded.charts, tables = excluded.tables, updated_at = excluded.updated_at`,
  ).run(workspaceId, docs, countKind("chart"), countKind("table"), atIso)
}

function upsertIndexStateInDb(db: BetterSqlite3.Database, update: IndexStateUpdate): void {
  const existing = db.prepare(
    `select keyword_state, vector_state, image_state, indexed_docs, last_error
     from index_state where workspace_id = ? and document_version_id = ? and index_name = ? and generation = ?`,
  ).get(update.workspaceId, update.documentVersionId, update.indexName, update.generation) as
    | { readonly keyword_state: "pending" | "ready" | "failed"; readonly vector_state: "pending" | "ready" | "failed" | "disabled"; readonly image_state: "pending" | "ready" | "failed" | "disabled"; readonly indexed_docs: number; readonly last_error: string | null }
    | undefined

  db.prepare(
    `insert into index_state (
       workspace_id, document_version_id, index_name, generation,
       keyword_state, vector_state, image_state, indexed_docs, last_error, updated_at
     ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     on conflict (workspace_id, document_version_id, index_name, generation) do update set
       keyword_state = excluded.keyword_state, vector_state = excluded.vector_state, image_state = excluded.image_state,
       indexed_docs = excluded.indexed_docs, last_error = excluded.last_error, updated_at = excluded.updated_at`,
  ).run(
    update.workspaceId, update.documentVersionId, update.indexName, update.generation,
    update.keywordState ?? existing?.keyword_state ?? "pending",
    update.vectorState ?? existing?.vector_state ?? "pending",
    update.imageState ?? existing?.image_state ?? "disabled",
    update.indexedDocs ?? existing?.indexed_docs ?? 0,
    update.lastError === undefined ? (existing?.last_error ?? null) : update.lastError,
    update.updatedAt,
  )
  reconcileCorpusStatsInCatalog(db, update.workspaceId, update.updatedAt)
}

function ensureActiveGenerationInDb(
  db: BetterSqlite3.Database,
  params: { readonly workspaceId: Id<"ws">; readonly indexName: string; readonly namespace: string; readonly modelFingerprint: string; readonly dims: number; readonly nowIso: string },
): IndexGenerationRecord {
  const active = db.prepare(
    `select workspace_id, index_name, generation, namespace, state, model_fingerprint, dims
     from index_generation where workspace_id = ? and index_name = ? and state = 'active' limit 1`,
  ).get(params.workspaceId, params.indexName) as
    | { readonly workspace_id: Id<"ws">; readonly index_name: string; readonly generation: number; readonly namespace: string; readonly state: "building" | "active" | "retired"; readonly model_fingerprint: string; readonly dims: number }
    | undefined
  if (active) {
    return {
      workspaceId: active.workspace_id, indexName: active.index_name, generation: active.generation,
      namespace: active.namespace, state: active.state, modelFingerprint: active.model_fingerprint, dims: active.dims,
    }
  }
  db.prepare(
    `insert into index_generation (workspace_id, index_name, generation, namespace, state, model_fingerprint, dims, created_at)
     values (?, ?, 1, ?, 'active', ?, ?, ?)`,
  ).run(params.workspaceId, params.indexName, params.namespace, params.modelFingerprint, params.dims, params.nowIso)
  return {
    workspaceId: params.workspaceId, indexName: params.indexName, generation: 1,
    namespace: params.namespace, state: "active", modelFingerprint: params.modelFingerprint, dims: params.dims,
  }
}

function readRollbackRetentionInDb(db: BetterSqlite3.Database, workspaceId: Id<"ws">, documentVersionId: Id<"dv">) {
  const dv = db.prepare("select document_id, state from document_version where workspace_id = ? and id = ?").get(workspaceId, documentVersionId) as { readonly document_id: string; readonly state: string } | undefined
  if (!dv) return null
  if (dv.state !== "superseded") return { state: dv.state, supersededRank: 0, hasRetainedBlobs: true }
  const ranked = db.prepare(
    `with r as (
       select id, row_number() over (partition by workspace_id, document_id order by coalesce(superseded_at, created_at) desc, version_no desc) as rn
       from document_version where workspace_id = ? and document_id = ? and state = 'superseded'
     ) select rn from r where id = ?`,
  ).get(workspaceId, dv.document_id, documentVersionId) as { readonly rn: number } | undefined
  const counts = db.prepare(
    `select
       (select count(*) from page where workspace_id = ? and document_version_id = ? and (image_sha256 is not null or text_sha256 is not null)) as page_blobs,
       (select count(*) from item_version where workspace_id = ? and document_version_id = ? and crop_sha256 is not null) as crop_blobs,
       (select count(*) from asset where workspace_id = ? and document_version_id = ?) as assets`,
  ).get(workspaceId, documentVersionId, workspaceId, documentVersionId, workspaceId, documentVersionId) as { readonly page_blobs: number; readonly crop_blobs: number; readonly assets: number }
  return { state: dv.state, supersededRank: ranked?.rn ?? 0, hasRetainedBlobs: counts.page_blobs + counts.crop_blobs + counts.assets > 0 }
}

function queryIndexableBatch(
  writer: CatalogWriter,
  sql: string,
  args: readonly unknown[],
): Promise<readonly IndexableItemRow[]> {
  return Promise.resolve(
    writer.readOnly((db) => (db.prepare(sql).all(...args) as RawIndexableItem[]).map((r) => hydrateIndexableMetadata(db, r))),
  )
}

function readCorpusIdInDb(db: BetterSqlite3.Database): string {
  const row = db.prepare("select corpus_id from corpus where singleton = 1").get() as { readonly corpus_id: string } | undefined
  if (!row) throw new Error("Corpus singleton row missing")
  return row.corpus_id
}

function queryItemIds(writer: CatalogWriter, sql: string, args: readonly unknown[]): Promise<readonly Id<"itv">[]> {
  return Promise.resolve(writer.readOnly((db) => (db.prepare(sql).all(...args) as { readonly id: Id<"itv"> }[]).map((r) => r.id)))
}

export const LIVE_RETRY_SUPERSEDED_ORDINAL_BASE = 10_000

const ACTIVE_VERSION_ITEM_PREDICATE =
  `((dv.state = 'superseded' and iv.ordinal <= ${String(LIVE_RETRY_SUPERSEDED_ORDINAL_BASE)}) or iv.status <> 'superseded')`

export function createSqliteIndexCatalogStore(writer: CatalogWriter): IndexCatalogStore {
  return {
    getCorpusId: () => Promise.resolve(writer.readOnly(readCorpusIdInDb)),
    listVersionItemsBatch: ({ workspaceId, documentVersionId, afterId, limit }) =>
      queryIndexableBatch(
        writer,
        afterId
          ? `${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.document_version_id = ? and ${ACTIVE_VERSION_ITEM_PREDICATE} and iv.id > ? order by iv.id asc limit ?`
          : `${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.document_version_id = ? and ${ACTIVE_VERSION_ITEM_PREDICATE} order by iv.id asc limit ?`,
        afterId ? [workspaceId, documentVersionId, afterId, limit] : [workspaceId, documentVersionId, limit],
      ),
    listLiveItemsBatch: ({ workspaceId, afterId, limit }) =>
      queryIndexableBatch(
        writer,
        afterId
          ? `${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null and iv.id > ? order by iv.id asc limit ?`
          : `${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null order by iv.id asc limit ?`,
        afterId ? [workspaceId, afterId, limit] : [workspaceId, limit],
      ),
    listVersionItemIds: (workspaceId, documentVersionId) =>
      queryItemIds(writer, "select id from item_version where workspace_id = ? and document_version_id = ? order by id asc", [workspaceId, documentVersionId]),
    listSupersededVersionItemIds: (workspaceId, documentVersionId) =>
      queryItemIds(
        writer,
        `select iv.id from item_version iv
         join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         where iv.workspace_id = ? and iv.document_version_id = ? and iv.status = 'superseded'
           and (dv.state <> 'superseded' or iv.ordinal > ${String(LIVE_RETRY_SUPERSEDED_ORDINAL_BASE)})
         order by iv.id asc`,
        [workspaceId, documentVersionId],
      ),
    listLiveItemIds: (workspaceId) =>
      queryItemIds(
        writer,
        `select iv.id from item_version iv join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null order by iv.id asc`,
        [workspaceId],
      ),
    getItemsByIds: (workspaceId, ids) =>
      ids.length === 0 ? Promise.resolve([]) : queryIndexableBatch(writer, `${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.id in (${ids.map(() => "?").join(", ")}) order by iv.id asc`, [workspaceId, ...ids]),
    listVersionPages: (workspaceId, documentVersionId) => listVersionPagesFromCatalog(writer, workspaceId, documentVersionId),
    listLivePages: (workspaceId) => listLivePagesFromCatalog(writer, workspaceId),
    upsertIndexState: (update) => writer.write((db) => { upsertIndexStateInDb(db, update) }),
    ensureActiveGeneration: (params) => writer.write((db) => ensureActiveGenerationInDb(db, params)),
    createBuildingGeneration: (params) => writer.write((db) => {
      db.prepare("insert into index_generation (workspace_id, index_name, generation, namespace, state, model_fingerprint, dims, created_at) values (?, ?, ?, ?, 'building', ?, ?, ?)").run(
        params.workspaceId, params.indexName, params.generation, params.namespace, params.modelFingerprint, params.dims, params.nowIso,
      )
      return { ...params, state: "building" as const }
    }),
    switchActiveGeneration: (params) => writer.write((db) => {
      db.prepare("update index_generation set state = 'retired' where workspace_id = ? and index_name = ? and generation = ?").run(params.workspaceId, params.indexName, params.oldGeneration)
      db.prepare("update index_generation set state = 'active' where workspace_id = ? and index_name = ? and generation = ?").run(params.workspaceId, params.indexName, params.newGeneration)
    }),
    getRollbackRetentionInfo: (workspaceId, documentVersionId) => Promise.resolve(writer.readOnly((db) => readRollbackRetentionInDb(db, workspaceId, documentVersionId))),
    reconcileCorpusStats: (workspaceId, atIso) => writer.write((db) => { reconcileCorpusStatsInCatalog(db, workspaceId, atIso) }),
  }
}
