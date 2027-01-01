import type { ReleasedAnswer } from "../../domain/answer/release"
import type { Clock } from "../../domain/clock"
import type { Hasher, Id, IdGen } from "../../domain/ids"
import { InvalidCursorError } from "../../domain/search/cursor"
import { evaluatePinnedScope } from "../chat/editions"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { decodeJobCursor, encodeJobCursor } from "../local/jobs"
import { principalActorId, toWorkspaceScope, type Principal } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"
import {
  buildPinnedScopeAuth,
  EMPTY_STALE_PINNED_SCOPE,
  projectAnswerWithLiveAccessInDb,
  projectChatAnswerWithLiveAccessInDb,
  type PinnedScopeAuth,
} from "./release-recheck"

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

function loadLinkedConversationScope(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly askId: string; readonly hasher?: Hasher },
): PinnedScopeAuth | null {
  const linked = db
    .prepare(
      `select ct.conversation_id, c.source_count
       from conversation_turn ct
       left join conversation c on c.workspace_id = ct.workspace_id and c.id = ct.conversation_id
       where ct.workspace_id = ? and ct.ask_id = ?
       limit 1`,
    )
    .get(params.workspaceId, params.askId) as
    | { readonly conversation_id: string; readonly source_count: number | null }
    | undefined
  if (!linked) return null
  if (!params.hasher || linked.source_count === null) return EMPTY_STALE_PINNED_SCOPE
  const scope = evaluatePinnedScope(db, {
    workspaceId: params.workspaceId,
    conversationId: linked.conversation_id,
    expectedSourceCount: linked.source_count,
    hasher: params.hasher,
  })
  return buildPinnedScopeAuth(scope)
}

function project(
  db: SqlDbLike,
  params: { readonly workspace: Id<"ws">; readonly row: AskRow; readonly hasher?: Hasher },
) {
  const { workspace, row, hasher } = params
  const rawAnswer = row.released_json ? (JSON.parse(row.released_json) as ReleasedAnswer) : null
  if (!rawAnswer) return { id: row.id, state: row.state, createdAt: row.created_at, answer: null }
  const chatScope = loadLinkedConversationScope(db, { workspaceId: workspace, askId: row.id, hasher })
  const answer = chatScope
    ? projectChatAnswerWithLiveAccessInDb(db, { workspaceId: workspace, answer: rawAnswer, pinnedScope: chatScope })
    : projectAnswerWithLiveAccessInDb(db, workspace, rawAnswer)
  return { id: row.id, state: row.state, createdAt: row.created_at, answer }
}

export class LinkedAskDeleteConflictError extends Error {
  readonly code = "conflict" as const
  constructor() {
    super("Conversation-linked asks must be deleted through their conversation.")
    this.name = "LinkedAskDeleteConflictError"
  }
}

export interface AskInput { question: string; includeSuspect?: boolean }
export interface AskJob {
  askId: string
  includeSuspect: boolean
  source: "mcp" | "api"
  stream: boolean
  conversationId?: Id<"cnv">
  turnId?: Id<"trn">
}
export interface StartOptions { requestId:string;source:AskJob["source"];stream:boolean;budgetMicros?:number|null }
export interface AskStorage {
  writer: SqlWriterLike
  clock: Clock
  idGen: IdGen
  hasher?: Hasher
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
      const {source,stream,requestId,tableVersion,budgetMicros = null} = options
      const owner = askOwner(p)
      const id = ids.next("ask")
      const now = clock.now().toISOString()
      const payload: AskJob = { askId: id, includeSuspect: input.includeSuspect ?? false, source, stream }
      return writer.write(async (db) => {
        db.prepare(`insert into ask (workspace_id,id,created_by,principal_json,question,state,route_table_version,created_at)
          values (?,?,?,?,?,'queued',?,?)`).run(owner.workspaceId, id, owner.userId,
          JSON.stringify(owner, (_, v: unknown) => v instanceof Set ? [...v] : v), input.question, tableVersion, now)
        db.prepare(`insert into job (workspace_id,id,type,state,run_after,max_attempts,idempotency_key,payload_json,budget_micros,created_at,updated_at)
          values (?,?,'ask.run','queued',?,1,?,?,?,?,?)`).run(owner.workspaceId, ids.next("job"), now, id, JSON.stringify(payload), budgetMicros, now, now)
        audit(db, p, {requestId,action:"ask.create",id})
        const body = { id, state: "queued" as const }
        await deps.saveReplay(db,toWorkspaceScope(p,requestId),{status:202,body})
        return body
      })
    },
    remove(p: Principal, id: string, requestId: string) {
      const owner = askOwner(p)
      return writer.write(async (db) => {
        const owned = db
          .prepare("select 1 from ask where workspace_id=? and created_by=? and id=?")
          .get(owner.workspaceId, owner.userId, id)
        if (!owned) return false
        const linked = db
          .prepare(
            `select 1 from conversation_turn where workspace_id=? and ask_id=?
             union all
             select 1 from conversation_dispatch where workspace_id=? and ask_id=?
             limit 1`,
          )
          .get(owner.workspaceId, id, owner.workspaceId, id)
        if (linked) throw new LinkedAskDeleteConflictError()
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

export function readAskSettledCostMicros(writer: SqlWriterLike, p: Principal, id: string): number | null {
  const owner = askOwner(p)
  return writer.readOnly((db) => {
    const exists = db.prepare("select 1 from ask where workspace_id=? and created_by=? and id=?")
      .get(owner.workspaceId, owner.userId, id)
    if (!exists) return null
    const row = db.prepare("select coalesce(sum(cost_micros), 0) as total from usage_ledger where workspace_id=? and ask_id=?")
      .get(owner.workspaceId, id) as { readonly total: number }
    return row.total
  })
}

export function createAskStore(deps: AskStorage) {
  const { writer, clock, hasher } = deps
  return {
    ...streamStore(writer,clock),
    ...askWrites(deps),
    get(p: Principal, id: string) {
      const owner = askOwner(p)
      return writer.readOnly((db) => {
        const row = db.prepare("select id,state,created_at,released_json from ask where workspace_id=? and created_by=? and id=?")
          .get(owner.workspaceId, owner.userId, id) as AskRow | undefined
        return row ? project(db, { workspace: owner.workspaceId, row, hasher }) : null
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
        const data = rows.slice(0,limit).map((r) => project(db, { workspace: owner.workspaceId, row: r, hasher }))
        const last = data.at(-1)
        const hasMore = rows.length > limit
        return { data, page: { hasMore, nextCursor: hasMore && last ? encodeJobCursor(last.createdAt,last.id) : null } }
      })
    },
  }
}
