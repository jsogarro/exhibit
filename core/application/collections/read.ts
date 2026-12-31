import type { Entry } from "../../domain/collections/types"
import type { SqlDbLike } from "../deletion/types"
import type { pageWindow } from "./page"

interface BoardRow {
  id: string
  name: string
  description: string | null
  updatedAt: string
  createdAt: string
  removed: string
  count: number
}

const boards =
  `select c.id,c.name,c.description,c.created_at as createdAt,c.updated_at as updatedAt,c.removed_entries_json as removed,
  (select count(*) from collection_member m where m.workspace_id=c.workspace_id and m.collection_id=c.id)
  + (select count(*) from json_each(c.removed_entries_json)) as count
  from collection c where c.workspace_id=? and c.deleted_at is null`

export function boardRow(db: SqlDbLike, ws: string, id: string) {
  return db.prepare(boards + " and c.id=?").get(ws, id) as BoardRow | undefined
}

export function summary(row: BoardRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    count: row.count,
    etag: '"' + row.updatedAt + '"',
  }
}

export function listBoards(db: SqlDbLike, ws: string, window: ReturnType<typeof pageWindow>) {
  const rows = db.prepare(boards + " and (c.created_at,c.id)>(?,?) order by c.created_at,c.id limit ?").all(
    ws,
    ...window.params,
  ) as BoardRow[]
  return window.result(rows.map(summary))
}

export function boardEntries(db: SqlDbLike, ws: string, row: BoardRow): Entry[] {
  const live = db.prepare(
    `select m.id,m.member_type as memberType,coalesce(m.item_id,m.report_id,m.dashboard_id,m.family_id) as memberId,
    m.position,v.id as itemVersionId,
    case when d.deleted_at is not null then null else coalesce(v.title,r.title,b.title,f.title) end as title,
    case when d.deleted_at is null then v.page_no end as page,
    case when d.deleted_at is not null then 'in trash'
      when v.status='superseded' and v.crop_sha256 is null and p.image_sha256 is null then 'pruned'
      when r.deleted_at is not null or b.deleted_at is not null then 'removed'
      else 'available' end as state
    from collection_member m
    left join item i on i.workspace_id=m.workspace_id and i.id=m.item_id
    left join document d on d.workspace_id=i.workspace_id and d.id=i.document_id
    left join item_version v on v.workspace_id=i.workspace_id and v.item_id=i.id
      and (v.id=m.pinned_item_version_id or (m.pinned_item_version_id is null and v.status='live'))
    left join page p on p.workspace_id=v.workspace_id and p.document_version_id=v.document_version_id and p.page_no=v.page_no
    left join report r on r.workspace_id=m.workspace_id and r.id=m.report_id
    left join dashboard b on b.workspace_id=m.workspace_id and b.id=m.dashboard_id
    left join chart_family f on f.workspace_id=m.workspace_id and f.id=m.family_id
    where m.workspace_id=? and m.collection_id=?`,
  ).all(ws, row.id) as Entry[]
  const removed = Object.entries(JSON.parse(row.removed) as Record<string, number>).map((
    [id, position],
  ): Entry => ({
    id,
    position,
    memberType: "item",
    memberId: null,
    itemVersionId: null,
    title: null,
    page: null,
    state: "removed",
  }))
  return [...live, ...removed].toSorted((a, b) => a.position - b.position)
}

export function touchBoard(db: SqlDbLike, ws: string, { row, now }: { row: BoardRow; now: string }) {
  // Distinct revisions are necessary even if the clock stalls between writes.
  const next = new Date(Math.max(Date.parse(now), Date.parse(row.updatedAt) + 1)).toISOString()
  db.prepare("update collection set updated_at=? where workspace_id=? and id=?").run(next, ws, row.id)
  return next
}
