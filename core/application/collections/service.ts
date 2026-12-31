import type { MemberKind } from "../../domain/collections/types"
import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"
import { type ListOptions, pageWindow } from "./page"
import { boardEntries, boardRow, listBoards, summary, touchBoard } from "./read"
import { type CollectionStorage, edit, type EditResult, userScope } from "./transaction"

interface BoardPatch {
  name?: string
  description?: string | null
}
interface MemberInput {
  memberType: MemberKind
  memberId: string
  pinnedItemVersionId?: string
}

const targets: Record<MemberKind, string> = {
  item:
    "select i.id from item i join document d on d.workspace_id=i.workspace_id and d.id=i.document_id where i.workspace_id=? and i.id=? and d.deleted_at is null",
  report: "select id from report where workspace_id=? and id=? and deleted_at is null",
  dashboard: "select id from dashboard where workspace_id=? and id=? and deleted_at is null",
  family: "select id from chart_family where workspace_id=? and id=?",
}

function validateMember(db: SqlDbLike, ws: string, input: MemberInput) {
  if (!db.prepare(targets[input.memberType]).get(ws, input.memberId)) return "not_found"
  if (!input.pinnedItemVersionId) return null
  if (input.memberType !== "item") return "invalid_parameter"
  const pin = db.prepare(
    "select 1 from item_version where workspace_id=? and item_id=? and id=? and status!='staged'",
  )
    .get(ws, input.memberId, input.pinnedItemVersionId)
  return pin ? null : "invalid_parameter"
}

function change(
  deps: CollectionStorage,
  p: Principal,
  { id, patch, tag, requestId }: { id: string; patch: BoardPatch | null; tag: string | null; requestId: string },
) {
  const { workspaceId: ws } = userScope(p)
  const action = patch ? "collection.update" : "collection.delete"
  return edit(
    deps,
    { principal: p, id, requestId, action, status: 200 },
    (db, now): EditResult<{ id: string }> => {
      const row = boardRow(db, ws, id)
      if (!row) return { error: "not_found" }
      if (!tag) return { error: "precondition_required" }
      if (tag !== "*" && tag !== summary(row).etag) return { error: "precondition_failed" }
      if (patch) {
        db.prepare("update collection set name=?,description=? where workspace_id=? and id=?")
          .run(
            patch.name ?? row.name,
            patch.description === undefined ? row.description : patch.description,
            ws,
            id,
          )
      } else db.prepare("update collection set deleted_at=? where workspace_id=? and id=?").run(now, ws, id)
      touchBoard(db, ws, { row, now })
      return { body: { id } }
    },
  )
}

function add(
  deps: CollectionStorage,
  p: Principal,
  { id, input, requestId }: { id: string; input: MemberInput; requestId: string },
) {
  const { workspaceId: ws, userId } = userScope(p)
  return edit(
    deps,
    { principal: p, id, requestId, action: "collection.add", status: 201 },
    (db, now): EditResult<{ id: string }> => {
      const row = boardRow(db, ws, id)
      if (!row) return { error: "not_found" }
      const error = validateMember(db, ws, input)
      if (error) return { error }
      const entry = deps.idGen.next("cmb")
      const field = input.memberType + "_id"
      const last = db.prepare(`select max(pos) as pos from (
          select position as pos from collection_member where workspace_id=? and collection_id=?
          union all select value from json_each(?))`).get(ws, id, row.removed) as { pos: number | null }
      const result = db.prepare(
        `insert into collection_member (workspace_id,collection_id,id,member_type,${field},pinned_item_version_id,position,added_by,added_at)
          values (?,?,?,?,?,?,?,?,?) on conflict do nothing`,
      ).run(
        ws,
        id,
        entry,
        input.memberType,
        input.memberId,
        input.pinnedItemVersionId ?? null,
        (last.pos ?? 0) + 1,
        userId,
        now,
      )
      if (!result.changes) return { error: "duplicate" }
      touchBoard(db, ws, { row, now })
      return { body: { id: entry } }
    },
  )
}

function remove(
  deps: CollectionStorage,
  p: Principal,
  { id, entry, requestId }: { id: string; entry: string; requestId: string },
) {
  const { workspaceId: ws } = userScope(p)
  return edit(
    deps,
    { principal: p, id, requestId, action: "collection.remove", status: 200 },
    (db, now): EditResult<{ id: string }> => {
      const row = boardRow(db, ws, id)
      if (!row) return { error: "not_found" }
      const deleted = db.prepare(
        "delete from collection_member where workspace_id=? and collection_id=? and id=?",
      ).run(ws, id, entry)
      const slots = JSON.parse(row.removed) as Record<string, number>
      if (!deleted.changes && !Object.hasOwn(slots, entry)) return { error: "not_found" }
      const remaining = Object.fromEntries(Object.entries(slots).filter(([slot]) => slot !== entry))
      db.prepare("update collection set removed_entries_json=? where workspace_id=? and id=?").run(
        JSON.stringify(remaining),
        ws,
        id,
      )
      touchBoard(db, ws, { row, now })
      return { body: { id: entry } }
    },
  )
}

export function createCollectionsService(deps: CollectionStorage) {
  const { writer, idGen } = deps
  function get(p: Principal, id: string) {
    const { workspaceId: ws } = userScope(p)
    return writer.readOnly((db) => {
      const row = boardRow(db, ws, id)
      return row ? { ...summary(row), entries: boardEntries(db, ws, row) } : null
    })
  }
  return {
    get,
    change: change.bind(null, deps),
    add: add.bind(null, deps),
    remove: remove.bind(null, deps),
    list(p: Principal, options: ListOptions) {
      const { workspaceId: ws } = userScope(p)
      return writer.readOnly((db) => listBoards(db, ws, pageWindow(options, ws + "/collections", deps.cursorSigner)))
    },
    create(p: Principal, input: { name: string; description?: string | null }, requestId: string) {
      const { workspaceId, userId } = userScope(p)
      const id = idGen.next("col")
      return edit(
        deps,
        { principal: p, id, requestId, action: "collection.create", status: 201 },
        (db, now) => {
          db.prepare(
            "insert into collection (workspace_id,id,name,description,owner_id,created_at,updated_at) values (?,?,?,?,?,?,?)",
          )
            .run(workspaceId, id, input.name, input.description ?? null, userId, now, now)
          return { body: { id } }
        },
      )
    },
  }
}
