import type { AskStorage } from "../ask/store"
import type { SqlDbLike } from "../deletion/types"
import { principalActorId, toWorkspaceScope, type Principal } from "../local/principal"
import type { Definition, Widget } from "../../domain/dashboards/definition.schema"
import type { Id } from "../../domain/ids"

export interface DashboardRow {
  id: string; title: string; versionId: string; versionNo: number; origin: string; json: string
}
export type Storage = AskStorage
type Origin = "user_edit" | "prompt" | "revert"
export interface VersionWrite {
  principal: Principal; id: string; title: string; parent?: DashboardRow; definition: Definition; origin: Origin
}
export class DashboardError extends Error {
  constructor(readonly reason: "missing" | "invalid" | "stale" | "required") { super(reason) }
}

export const currentSelect = `select d.id,d.title,v.id as versionId,v.version_no as versionNo,v.origin,v.definition_json as json
  from dashboard d join dashboard_version v on v.workspace_id=d.workspace_id and v.id=d.current_version_id
  where d.workspace_id=? and d.deleted_at is null`

export function current(db: SqlDbLike, ws: string, id: string) {
  const row = db.prepare(currentSelect + " and d.id=?").get(ws,id) as DashboardRow | undefined
  if (!row) throw new DashboardError("missing")
  return row
}

export function sourceRef(db: SqlDbLike, ws: string, w: Widget) {
  return db.prepare(`select iv.id as version from item_version iv join document d
    on d.workspace_id=iv.workspace_id and d.published_version_id=iv.document_version_id
    where iv.workspace_id=? and iv.item_id=? and iv.kind=? and iv.status='live' and iv.acl_scope='workspace'
    and d.deleted_at is null and iv.crop_sha256 is not null`).get(ws,w.itemId,w.kind) as { version: Id<"itv"> } | undefined
}

export function writeVersion(db: SqlDbLike, deps: Storage, input: VersionWrite) {
  const { principal } = input
  const ws = toWorkspaceScope(principal,"dashboard").workspaceId
  const owner = principal.kind === "system" ? principal.actAs : principal
  if (owner.kind === "share") throw new DashboardError("missing")
  const { id,title,parent,origin,definition } = input
  const now = deps.clock.now().toISOString()
  if (!parent) db.prepare("insert into dashboard(workspace_id,id,title,owner_id,created_at) values(?,?,?,?,?)").run(ws,id,title,owner.userId,now)
  const versionId = deps.idGen.next("dbv")
  const versionNo = (parent?.versionNo ?? 0) + 1
  db.prepare(`insert into dashboard_version(workspace_id,id,dashboard_id,version_no,origin,parent_version_id,definition_json,created_by,created_at)
    values(?,?,?,?,?,?,?,?,?)`).run(ws,versionId,id,versionNo,origin,parent?.versionId ?? null,JSON.stringify(definition),owner.userId,now)
  const projection = db.prepare(`insert into dashboard_tile(workspace_id,dashboard_version_id,tile_id,kind,binding_type,binding_id,pinned_item_version_id,x,y,w,h,user_edited)
    values(?,?,?,?,'item',?,?,?,?,?,?,?)`)
  for (const w of definition.widgets) {
    const ref = sourceRef(db,ws,w)
    if (!ref) throw new DashboardError("invalid")
    projection.run(ws,versionId,w.id,w.kind,w.itemId,ref.version,w.x,w.y,w.w,w.h,Number(origin === "user_edit"))
  }
  db.prepare("update dashboard set current_version_id=?,title=? where workspace_id=? and id=?").run(versionId,title,ws,id)
  return { id,title,versionId,versionNo,origin,definition }
}

export async function finishWrite<T>(db: SqlDbLike, deps: Storage,
  result: { p: Principal; requestId: string; action: string; id: string; status: number; body: T }) {
  const { p,requestId } = result
  const scope = toWorkspaceScope(p,requestId)
  db.prepare(`insert into audit_event(workspace_id,seq,id,at,actor_type,actor_id,action,target_type,target_id,outcome,request_id,details_json)
    select ?,coalesce(max(seq),0)+1,?,?,?,?,?,'dashboard',?,'ok',?,? from audit_event where workspace_id=?`)
    .run(scope.workspaceId,deps.idGen.next("aud"),deps.clock.now().toISOString(),scope.actor.kind,principalActorId(p),
      result.action,result.id,requestId,JSON.stringify({ dashboardId: result.id }),scope.workspaceId)
  await deps.saveReplay(db,scope,result)
  return result.body
}
