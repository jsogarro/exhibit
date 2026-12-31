import type { Clock } from "../../domain/clock"
import type { IdGen } from "../../domain/ids"
import type { CursorSigner } from "../../domain/search/cursor"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { type Principal, principalActorId, toWorkspaceScope } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"

export interface CollectionStorage {
  cursorSigner: CursorSigner
  writer: SqlWriterLike
  clock: Clock
  idGen: IdGen
  saveReplay(db: SqlDbLike, scope: WorkspaceScope, result: { status: number; body: unknown }): Promise<void>
}

export type Failure =
  | "not_found"
  | "precondition_failed"
  | "precondition_required"
  | "duplicate"
  | "invalid_parameter"
export type EditResult<T> = { body: T } | { error: Failure }

export function userScope(p: Principal) {
  if (p.kind === "share") throw new Error("A local user is required")
  return p.kind === "system" ? p.actAs : p
}

interface Change {
  principal: Principal
  requestId: string
  action: string
  id: string
  status: number
}

export function edit<T>(
  deps: CollectionStorage,
  change: Change,
  fn: (db: SqlDbLike, now: string) => EditResult<T>,
) {
  const scope = toWorkspaceScope(change.principal, change.requestId)
  return deps.writer.unitOfWork(async (db) => {
    const now = deps.clock.now().toISOString()
    const result = fn(db, now)
    if ("error" in result) return result
    db.prepare(
      `insert into audit_event (workspace_id,seq,id,at,actor_type,actor_id,action,target_type,target_id,outcome,request_id,details_json)
      select ?,coalesce(max(seq),0)+1,?,?,?,?,?,?,?,'ok',?,'{}' from audit_event where workspace_id=?`,
    )
      .run(
        scope.workspaceId,
        deps.idGen.next("aud"),
        now,
        scope.actor.kind,
        principalActorId(change.principal),
        change.action,
        change.action.split(".")[0],
        change.id,
        change.requestId,
        scope.workspaceId,
      )
    await deps.saveReplay(db, scope, { status: change.status, body: result.body })
    return result
  })
}
