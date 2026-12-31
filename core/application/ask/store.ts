import type { ReleasedAnswer } from "../../domain/answer/release"
import type { Clock } from "../../domain/clock"
import type { IdGen } from "../../domain/ids"
import type { Id } from "../../domain/ids"
import { InvalidCursorError } from "../../domain/search/cursor"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { decodeJobCursor, encodeJobCursor } from "../local/jobs"
import { principalActorId, toWorkspaceScope, type Principal } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"

interface AskRow {
  id: string
  state: string
  created_at: string
  released_json: string | null
}

function askOwner(p: Principal) {
  if (p.kind === "share") throw new Error("An ask requires a user")
  return p.kind === "system" ? p.actAs : p
}

function project(db: SqlDbLike, workspace: string, row: AskRow) {
  let answer = row.released_json ? JSON.parse(row.released_json) as ReleasedAnswer : null
  if (answer) {
    const live = db.prepare(`select 1 from document_version v join document d
      on d.workspace_id=v.workspace_id and d.id=v.document_id
      where v.workspace_id=? and v.id=? and d.deleted_at is null`)
    answer = { ...answer, sentences: answer.sentences.map((s) =>
      s.refs.every((r) => live.get(workspace, r.documentVersionId)) ? s : { ...s, text: null, inTrash: true }) }
  }
  return { id: row.id, state: row.state, createdAt: row.created_at, answer }
}

export interface AskInput { question: string; includeSuspect?: boolean }
export interface AskJob { askId: string; includeSuspect: boolean; source: "mcp" | "api"; stream: boolean }
export interface StartOptions { requestId:string;source:AskJob["source"];stream:boolean }
export interface AskStorage {
  writer: SqlWriterLike
  clock: Clock
  idGen: IdGen
  saveReplay(db: SqlDbLike, scope: WorkspaceScope, result:{status:number;body:unknown}): Promise<void>
}

function streamStore(writer: SqlWriterLike, clock: Clock) {
  return {
    streamJob(p: Principal, id: string) {
      const owner = askOwner(p)
      return writer.readOnly((db) => db.prepare(`select j.id,json_extract(j.payload_json,'$.stream') as streaming
        from ask a join job j on j.workspace_id=a.workspace_id and j.idempotency_key=a.id and j.type='ask.run'
        where a.workspace_id=? and a.created_by=? and a.id=?`).get(owner.workspaceId,owner.userId,id) as
        {id:Id<"job">; streaming:number} | undefined)
    },
    cancelDisconnected(p: Principal,id: string) {
      const owner = askOwner(p)
      const now = clock.now().toISOString()
      return writer.write((db) => {
        const row = db.prepare(`update job set cancel_requested_at=?,state=case when state='queued' then 'canceled' else state end
          where workspace_id=? and type='ask.run' and idempotency_key=? and json_extract(payload_json,'$.stream')=1
          and state in ('queued','leased') and exists(select 1 from ask where workspace_id=? and created_by=? and id=?
          and state in ('queued','running')) returning id`).get(now,owner.workspaceId,id,owner.workspaceId,owner.userId,id) as {id:string}|undefined
        if (!row) return
        db.prepare("update ask set state='canceled',finished_at=? where workspace_id=? and id=?").run(now,owner.workspaceId,id)
        db.prepare(`insert into job_event (workspace_id,job_id,seq,at,stage,detail_json)
          select ?,?,coalesce(max(seq),0)+1,?,'ask.failed','{"state":"canceled"}' from job_event where workspace_id=? and job_id=?`)
          .run(owner.workspaceId,row.id,now,owner.workspaceId,row.id)
      })
    },
  }
}

function askWrites(deps: AskStorage) {
  const { writer, clock, idGen:ids } = deps
  function audit(db: SqlDbLike, p: Principal, details: {requestId:string; action:string; id:string}) {
    const {requestId,action,id} = details
    const scope = toWorkspaceScope(p, requestId)
    db.prepare(`insert into audit_event
      (workspace_id,seq,id,at,actor_type,actor_id,action,target_type,target_id,outcome,request_id,details_json)
      select ?,coalesce(max(seq),0)+1,?,?,?,?,?,'ask',?,'ok',?,? from audit_event where workspace_id=?`)
      .run(scope.workspaceId, ids.next("aud"), clock.now().toISOString(), scope.actor.kind, principalActorId(p),
        action, id, requestId, JSON.stringify({ askId: id }), scope.workspaceId)
  }
  return {
    start(p: Principal, input: AskInput, options: StartOptions & {tableVersion:string}) {
      const {source,stream,requestId,tableVersion} = options
      const owner = askOwner(p)
      const id = ids.next("ask")
      const now = clock.now().toISOString()
      const payload: AskJob = { askId: id, includeSuspect: input.includeSuspect ?? false, source, stream }
      return writer.write(async (db) => {
        db.prepare(`insert into ask (workspace_id,id,created_by,principal_json,question,state,route_table_version,created_at)
          values (?,?,?,?,?,'queued',?,?)`).run(owner.workspaceId, id, owner.userId,
          JSON.stringify(owner, (_, v: unknown) => v instanceof Set ? [...v] : v), input.question, tableVersion, now)
        db.prepare(`insert into job (workspace_id,id,type,state,run_after,max_attempts,idempotency_key,payload_json,created_at,updated_at)
          values (?,?,'ask.run','queued',?,1,?,?,?,?)`).run(owner.workspaceId, ids.next("job"), now, id, JSON.stringify(payload), now, now)
        audit(db, p, {requestId,action:"ask.create",id})
        const body = { id, state: "queued" as const }
        await deps.saveReplay(db,toWorkspaceScope(p,requestId),{status:202,body})
        return body
      })
    },
    remove(p: Principal, id: string, requestId: string) {
      const owner = askOwner(p)
      return writer.write(async (db) => {
        const removed = db.prepare("delete from ask where workspace_id=? and created_by=? and id=?").run(owner.workspaceId,owner.userId,id)
        if (!removed.changes) return false
        const now = clock.now().toISOString()
        db.prepare(`update job set cancel_requested_at=?, state=case when state='queued' then 'canceled' else state end
          where workspace_id=? and type='ask.run' and idempotency_key=? and state in ('queued','leased')`).run(now,owner.workspaceId,id)
        audit(db,p,{requestId,action:"ask.delete",id})
        await deps.saveReplay(db,toWorkspaceScope(p,requestId),{status:200,body:{id}})
        return true
      })
    },
  }
}

export function createAskStore(deps: AskStorage) {
  const { writer, clock } = deps
  return {
    ...streamStore(writer,clock),
    ...askWrites(deps),
    get(p: Principal, id: string) {
      const owner = askOwner(p)
      return writer.readOnly((db) => {
        const row = db.prepare("select id,state,created_at,released_json from ask where workspace_id=? and created_by=? and id=?")
          .get(owner.workspaceId, owner.userId, id) as AskRow | undefined
        return row ? project(db, owner.workspaceId, row) : null
      })
    },
    list(p: Principal, limit: number, cursor?: string) {
      const owner = askOwner(p)
      const before = cursor ? decodeJobCursor(cursor) : null
      if (cursor && !before) throw new InvalidCursorError()
      return writer.readOnly((db) => {
        const rows = db.prepare(`select id,state,created_at,released_json from ask where workspace_id=? and created_by=?
          ${before ? "and (created_at,id)<(?,?)" : ""} order by created_at desc,id desc limit ?`)
          .all(owner.workspaceId, owner.userId, ...(before ? [before.createdAt,before.id] : []), limit+1) as AskRow[]
        const data = rows.slice(0,limit).map((r) => project(db, owner.workspaceId, r))
        const last = data.at(-1)
        const hasMore = rows.length > limit
        return { data, page: { hasMore, nextCursor: hasMore && last ? encodeJobCursor(last.createdAt,last.id) : null } }
      })
    },
  }
}
