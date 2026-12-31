import type { CommentInput, CommentTarget } from "../../domain/collections/types"
import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"
import { type ListOptions, pageWindow } from "../collections/page"
import { type CollectionStorage, edit, type EditResult, userScope } from "../collections/transaction"

const subjects: Record<CommentTarget, string> = {
  item:
    "select d.deleted_at as trashed from item i join document d on d.workspace_id=i.workspace_id and d.id=i.document_id where i.workspace_id=? and i.id=?",
  dashboard: "select deleted_at as trashed from dashboard where workspace_id=? and id=?",
  dashboard_tile:
    "select d.deleted_at as trashed from dashboard_tile t join dashboard d on d.workspace_id=t.workspace_id and d.current_version_id=t.dashboard_version_id where t.workspace_id=? and t.tile_id=?",
  report: "select deleted_at as trashed from report where workspace_id=? and id=?",
  collection: "select deleted_at as trashed from collection where workspace_id=? and id=?",
  series_lineage: "select null as trashed from series_lineage where workspace_id=? and id=?",
  ask: "select null as trashed from ask where workspace_id=? and id=?",
}

function subjectState(
  db: SqlDbLike,
  ws: string,
  { targetType: type, targetId: id }: Pick<CommentInput, "targetType" | "targetId">,
): "removed" | "in trash" | "available" {
  const row = db.prepare(subjects[type]).get(ws, id) as { trashed: string | null } | undefined
  if (!row) return "removed"
  return row.trashed ? "in trash" : "available"
}

function authoredVersion(db: SqlDbLike, ws: string, note: CommentInput) {
  if (note.targetType !== "item") return null
  const sql = note.itemVersionId ? "id=? and status!='staged'" : "status='live'"
  const args = note.itemVersionId ? [note.itemVersionId] : []
  const row = db.prepare("select id from item_version where workspace_id=? and item_id=? and " + sql)
    .get(ws, note.targetId, ...args) as { id: string } | undefined
  return row?.id ?? null
}

interface CommentRow {
  id: string
  targetType: CommentTarget
  targetId: string
  body: string
  itemVersionId: string | null
  anchorJson: string | null
  createdAt: string
  editedAt: string | null
  resolvedAt: string | null
}

function change(
  deps: CollectionStorage,
  p: Principal,
  { id, action, requestId, body }: { id: string; action: "update" | "resolve" | "delete"; requestId: string; body?: string },
) {
  const { workspaceId: ws, userId } = userScope(p)
  return edit(
    deps,
    { principal: p, id, requestId, action: "comment." + action, status: 200 },
    (db, now): EditResult<{ id: string }> => {
      const changes = {
        update: () =>
          db.prepare("update comment set body=?, edited_at=? where workspace_id=? and id=? and deleted_at is null").run(
            body,
            now,
            ws,
            id,
          ),
        resolve: () =>
          db.prepare("update comment set resolved_at=?, resolved_by=? where workspace_id=? and id=? and deleted_at is null")
            .run(
              now,
              userId,
              ws,
              id,
            ),
        delete: () =>
          db.prepare("update comment set deleted_at=? where workspace_id=? and id=? and deleted_at is null").run(
            now,
            ws,
            id,
          ),
      }
      return changes[action]().changes ? { body: { id } } : { error: "not_found" }
    },
  )
}

function create(deps: CollectionStorage, p: Principal, { note, requestId }: { note: CommentInput; requestId: string }) {
  const { workspaceId: ws, userId } = userScope(p)
  const id = deps.idGen.next("cmt")
  return edit(
    deps,
    { principal: p, action: "comment.create", requestId, id, status: 201 },
    (db, now): EditResult<{ id: string }> => {
      if (subjectState(db, ws, note) !== "available") {
        return { error: "not_found" }
      }
      const version = authoredVersion(db, ws, note)
      if (note.itemVersionId && !version) return { error: "invalid_parameter" }
      db.prepare(
        `insert into comment (workspace_id,id,target_type,target_id,anchor_json,item_version_id,author_id,body,created_at)
          values (?,?,?,?,?,?,?,?,?)`,
      ).run(
        ws,
        id,
        note.targetType,
        note.targetId,
        note.anchor ? JSON.stringify(note.anchor) : null,
        version,
        userId,
        note.body,
        now,
      )
      return { body: { id } }
    },
  )
}

export function createCommentsService(deps: CollectionStorage) {
  return {
    list(p: Principal, options: ListOptions & Pick<CommentInput, "targetType" | "targetId">) {
      const { targetType: type, targetId: id } = options
      const { workspaceId: ws } = userScope(p)
      const window = pageWindow(options, [ws, type, id].join("/"), deps.cursorSigner)
      return deps.writer.readOnly((db) => {
        const state = subjectState(db, ws, { targetType: type, targetId: id })
        const rows = db.prepare(
          `select id,target_type as targetType,target_id as targetId,body,item_version_id as itemVersionId,
          anchor_json as anchorJson,created_at as createdAt,edited_at as editedAt,resolved_at as resolvedAt
          from comment where workspace_id=? and target_type=? and target_id=? and deleted_at is null
          and (created_at,id)>(?,?) order by created_at,id limit ?`,
        ).all(ws, type, id, ...window.params) as CommentRow[]
        return window.result(rows.map(({ anchorJson, ...row }) => ({
          ...row,
          state,
          anchor: anchorJson ? JSON.parse(anchorJson) as NonNullable<CommentInput["anchor"]> : null,
        })))
      })
    },
    create: create.bind(null, deps),
    change: change.bind(null, deps),
  }
}
