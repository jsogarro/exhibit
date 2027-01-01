import * as path from "node:path"
import type BetterSqlite3 from "better-sqlite3"

import type {
  HydratedSearchItem,
  SearchCatalogStore,
  SearchCoverage,
  SearchFacets,
  SearchFilterInput,
  SimilarSeedRecord,
} from "../../application/search/types"
import type { Id } from "../../domain/ids"
import type { CatalogWriter } from "../catalog-sqlite/writer"
import { hydrateIndexableMetadata, INDEXABLE_SELECT, type RawIndexableItem } from "./catalog-index-store"

interface RawHydratedRow {
  readonly id: Id<"itv">
  readonly item_id: Id<"itm">
  readonly document_id: Id<"doc">
  readonly document_version_id: Id<"dv">
  readonly document_title: string | null
  readonly locator: string
  readonly publisher_name: string | null
  readonly series_name: string | null
  readonly edition_label: string | null
  readonly edition_period: string | null
  readonly page_no: number
  readonly ordinal: number
  readonly kind: "chart" | "table"
  readonly title: string
  readonly caption: string | null
  readonly summary: string
  readonly crop_sha256: string | null
  readonly page_image_sha256: string | null
  readonly vector_state: "ready" | "pending" | "failed" | "disabled" | null
}

const HYDRATE_SELECT = `
  select iv.id, iv.item_id, dv.document_id, iv.document_version_id,
         d.title as document_title, d.locator, pub.name as publisher_name, ps.name as series_name,
         e.label as edition_label, coalesce(e.period_date, e.published_date) as edition_period,
         iv.page_no, iv.ordinal, iv.kind,
         iv.title, iv.caption, iv.summary, iv.crop_sha256, p.image_sha256 as page_image_sha256,
         (select s.vector_state from index_state s
          where s.workspace_id = iv.workspace_id and s.document_version_id = iv.document_version_id
          order by s.generation desc limit 1) as vector_state
  from item_version iv
  join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
  join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
  left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
  left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
  left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
  left join page p on p.workspace_id = iv.workspace_id and p.document_version_id = iv.document_version_id and p.page_no = iv.page_no`

function reportTitle(title: string | null, locator: string): string {
  return title?.trim() ? title : path.win32.basename(locator)
}

function mapHydratedRow(r: RawHydratedRow): HydratedSearchItem {
  return {
    itemVersionId: r.id, itemId: r.item_id, documentId: r.document_id,
    documentVersionId: r.document_version_id, documentTitle: reportTitle(r.document_title, r.locator),
    publisherName: r.publisher_name, seriesName: r.series_name,
    editionLabel: r.edition_label, editionPeriod: r.edition_period,
    pageNo: r.page_no, ordinal: r.ordinal, kind: r.kind, title: r.title,
    caption: r.caption, summary: r.summary, cropSha256: r.crop_sha256,
    pageImageSha256: r.page_image_sha256, status: "live", vectorState: r.vector_state ?? "pending",
  }
}

function buildLiveFilterClauses(
  workspaceId: Id<"ws">,
  filters?: SearchFilterInput,
): { readonly whereSql: string; readonly args: unknown[] } {
  const clauses = ["iv.workspace_id = ?", "iv.status = 'live'", "d.deleted_at is null"]
  const args: unknown[] = [workspaceId]
  const push = (cond: string, val: unknown): void => {
    clauses.push(cond)
    args.push(val)
  }
  if (filters?.kind) push("iv.kind = ?", filters.kind)
  if (filters?.documentId) push("dv.document_id = ?", filters.documentId)
  if (filters?.documentVersionIds !== undefined) {
    if (filters.documentVersionIds.length === 0) {
      clauses.push("1 = 0")
    } else {
      clauses.push(`iv.document_version_id in (${filters.documentVersionIds.map(() => "?").join(", ")})`)
      args.push(...filters.documentVersionIds)
    }
  }
  if (filters?.publisherId) push("d.publisher_id = ?", filters.publisherId)
  if (filters?.seriesId) push("d.series_id = ?", filters.seriesId)
  const date = "coalesce(e.period_date, e.published_date)"
  const unknown = filters?.includeUndated ? `${date} is null or ` : ""
  if (filters?.editionFrom) push(`(${unknown}${date} >= ?)`, filters.editionFrom)
  if (filters?.editionTo) push(`(${unknown}${date} <= ?)`, filters.editionTo)
  if (filters?.collectionId) {
    push(
      `exists (select 1 from collection_member cm where cm.workspace_id = iv.workspace_id and cm.collection_id = ? and cm.item_id = iv.item_id)`,
      filters.collectionId,
    )
  }
  return { whereSql: clauses.join(" and "), args }
}

function hydrateLiveInDb(
  db: BetterSqlite3.Database,
  params: {
    readonly workspaceId: Id<"ws">
    readonly ids: readonly Id<"itv">[]
    readonly collectionId?: Id<"col">
    readonly documentVersionIds?: readonly Id<"dv">[]
  },
): { readonly items: readonly HydratedSearchItem[]; readonly dropped: number } {
  if (params.documentVersionIds?.length === 0) return { items: [], dropped: params.ids.length }
  const placeholders = params.ids.map(() => "?").join(", ")
  const extras: string[] = []
  const args: unknown[] = [params.workspaceId, ...params.ids]
  if (params.collectionId) {
    extras.push(
      "exists (select 1 from collection_member cm where cm.workspace_id = iv.workspace_id and cm.collection_id = ? and cm.item_id = iv.item_id)",
    )
    args.push(params.collectionId)
  }
  if (params.documentVersionIds) {
    extras.push(`iv.document_version_id in (${params.documentVersionIds.map(() => "?").join(", ")})`)
    args.push(...params.documentVersionIds)
  }
  const extraSql = extras.length > 0 ? ` and ${extras.join(" and ")}` : ""
  const rows = db.prepare(
    `${HYDRATE_SELECT} where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null and iv.id in (${placeholders})${extraSql}`,
  ).all(...args) as RawHydratedRow[]
  const byId = new Map(rows.map((r) => [r.id, mapHydratedRow(r)]))
  const items: HydratedSearchItem[] = []
  let dropped = 0
  for (const id of params.ids) {
    const found = byId.get(id)
    if (found) items.push(found)
    else dropped += 1
  }
  return { items, dropped }
}

function computeFacetsInDb(db: BetterSqlite3.Database, workspaceId: Id<"ws">, filters?: SearchFilterInput): SearchFacets {
  const { whereSql, args } = buildLiveFilterClauses(workspaceId, filters)
  const baseJoins = `
    from item_version iv
    join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
    join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
    left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id`
  const baseFrom = `${baseJoins} where ${whereSql}`
  const kindRows = db.prepare(`select iv.kind, count(*) as n ${baseFrom} group by iv.kind`).all(...args) as { readonly kind: "chart" | "table"; readonly n: number }[]
  const docRows = db
    .prepare(`select dv.document_id as id, d.title, d.locator, count(*) as n ${baseFrom} group by dv.document_id, d.title order by n desc, dv.document_id asc limit 50`)
    .all(...args) as { readonly id: Id<"doc">; readonly title: string | null; readonly locator: string; readonly n: number }[]
  const pubRows = db
    .prepare(
      `select pub.id as id, pub.name as name, count(*) as n ${baseJoins}
       join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
       where ${whereSql}
       group by pub.id, pub.name order by n desc, pub.name asc, pub.id asc limit 50`,
    )
    .all(...args) as { readonly id: Id<"pub">; readonly name: string; readonly n: number }[]
  const seriesRows = db
    .prepare(
      `select ps.id as id, ps.publisher_id as publisher_id, ps.name as name, count(*) as n ${baseJoins}
       join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
       where ${whereSql}
       group by ps.id, ps.publisher_id, ps.name order by n desc, ps.name asc, ps.id asc limit 50`,
    )
    .all(...args) as { readonly id: Id<"pser">; readonly publisher_id: Id<"pub">; readonly name: string; readonly n: number }[]
  const editionRows = db
    .prepare(
      `select coalesce(e.period_date, e.published_date) as period, count(*) as n ${baseFrom}
       and coalesce(e.period_date, e.published_date) is not null
       group by period order by period desc limit 100`,
    )
    .all(...args) as { readonly period: string; readonly n: number }[]
  let chart = 0
  let table = 0
  for (const k of kindRows) {
    if (k.kind === "chart") chart = k.n
    if (k.kind === "table") table = k.n
  }
  return {
    kinds: { chart, table },
    documents: docRows.map((d) => ({ id: d.id, title: reportTitle(d.title, d.locator), count: d.n })),
    publishers: pubRows.map((p) => ({ id: p.id, name: p.name, count: p.n })),
    series: seriesRows.map((s) => ({ id: s.id, publisherId: s.publisher_id, name: s.name, count: s.n })),
    editions: editionRows.map((e) => ({ period: e.period, count: e.n })),
  }
}

function readCoverageInDb(
  db: BetterSqlite3.Database,
  workspaceId: Id<"ws">,
  filters?: SearchFilterInput,
): SearchCoverage {
  if (filters?.documentVersionIds?.length === 0) return { keywordReady: 0, vectorReady: 0, total: 0 }
  const verClause = filters?.documentVersionIds
    ? ` and d.published_version_id in (${filters.documentVersionIds.map(() => "?").join(", ")})`
    : ""
  const args: unknown[] = filters?.documentVersionIds
    ? [workspaceId, ...filters.documentVersionIds]
    : [workspaceId]
  const rows = db.prepare(
    `select d.published_version_id as dv_id,
            (select s.keyword_state from index_state s where s.workspace_id = d.workspace_id and s.document_version_id = d.published_version_id order by s.generation desc limit 1) as kw,
            (select s.vector_state from index_state s where s.workspace_id = d.workspace_id and s.document_version_id = d.published_version_id order by s.generation desc limit 1) as vec
     from document d where d.workspace_id = ? and d.published_version_id is not null and d.deleted_at is null${verClause}`,
  ).all(...args) as { readonly kw: string | null; readonly vec: string | null }[]
  let keywordReady = 0
  let vectorReady = 0
  for (const r of rows) {
    if (r.kw === "ready") keywordReady += 1
    if (r.vec === "ready") vectorReady += 1
  }
  return { keywordReady, vectorReady, total: rows.length }
}

export function createSqliteSearchCatalogStore(
  writer: CatalogWriter,
  getVectorForDoc?: (docId: Id<"itv">) => Promise<Float32Array | null>,
): SearchCatalogStore {
  return {
    hydrateLive: (workspaceId, ids, scope) => {
      if (ids.length === 0) return Promise.resolve({ items: [], dropped: 0 })
      const opts = typeof scope === "string" ? { collectionId: scope } : (scope ?? {})
      return Promise.resolve(
        writer.readOnly((db) =>
          hydrateLiveInDb(db, {
            workspaceId,
            ids,
            collectionId: opts.collectionId,
            documentVersionIds: opts.documentVersionIds,
          }),
        ),
      )
    },
    facetCounts: (workspaceId, filters) => Promise.resolve(writer.readOnly((db) => computeFacetsInDb(db, workspaceId, filters))),
    getCoverage: (workspaceId, filters) => Promise.resolve(writer.readOnly((db) => readCoverageInDb(db, workspaceId, filters))),
    listSuggestions: (workspaceId, prefix, limit) =>
      Promise.resolve(writer.readOnly((db) => {
        const escaped = prefix.replace(/[\\%_]/g, "\\$&")
        const rows = db.prepare(
          `select distinct iv.title from item_version iv
           join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
           join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
           where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null and lower(iv.title) like lower(?) escape '\\'
           order by iv.title asc limit ?`,
        ).all(workspaceId, `${escaped}%`, limit) as { readonly title: string }[]
        return rows.map((r) => r.title)
      })),
    browseLiveItems: ({ workspaceId, filters, afterId, limit }) =>
      Promise.resolve(writer.readOnly((db) => {
        const { whereSql, args } = buildLiveFilterClauses(workspaceId, filters)
        const sql = `${HYDRATE_SELECT} where ${whereSql}${afterId ? " and iv.id > ?" : ""} order by iv.id asc limit ?`
        const rows = db.prepare(sql).all(...(afterId ? [...args, afterId, limit + 1] : [...args, limit + 1])) as RawHydratedRow[]
        const hasMore = rows.length > limit
        const items = (hasMore ? rows.slice(0, limit) : rows).map(mapHydratedRow)
        return { items, nextCursorId: hasMore && items.length > 0 ? items[items.length - 1].itemVersionId : null }
      })),
    hasLiveItems: (workspaceId) =>
      Promise.resolve(
        writer.readOnly((db) =>
          Boolean(
            db
              .prepare(
                `select 1 from item_version iv
                 join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
                 join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
                 where iv.workspace_id = ? and iv.status = 'live' and d.deleted_at is null
                 limit 1`,
              )
              .get(workspaceId),
          ),
        ),
      ),
    async getSimilarSeed(workspaceId, itemVersionId): Promise<SimilarSeedRecord | null> {
      const row = writer.readOnly((db) =>
        db.prepare(`${INDEXABLE_SELECT} where iv.workspace_id = ? and iv.id = ? and d.deleted_at is null`).get(workspaceId, itemVersionId) as RawIndexableItem | undefined,
      )
      if (!row) return null
      const meta = writer.readOnly((db) => hydrateIndexableMetadata(db, row))
      const vector = getVectorForDoc ? await getVectorForDoc(itemVersionId) : null
      return { itemVersionId: meta.itemVersionId, itemId: meta.itemId, structuralText: [meta.title, meta.seriesNames, meta.axisLabels].filter(Boolean).join(" "), vector }
    },
    getFamilyItemIds: (workspaceId, itemId) =>
      Promise.resolve(writer.readOnly((db) =>
        (db.prepare(
          `select distinct m2.item_id from chart_family_member m1
           join chart_family_member m2 on m2.workspace_id = m1.workspace_id and m2.family_id = m1.family_id
           where m1.workspace_id = ? and m1.item_id = ? and m1.status in ('auto', 'confirmed') and m2.status in ('auto', 'confirmed')`,
        ).all(workspaceId, itemId) as { readonly item_id: Id<"itm"> }[]).map((r) => r.item_id),
      )),
  }
}
