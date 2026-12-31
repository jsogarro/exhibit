import type { AnswerDraft } from "../../domain/answer/draft.schema"
import { releaseAnswer, type CapName, type ReleasedAnswer } from "../../domain/answer/release"
import { verifyDraft } from "../../domain/answer/verifier"
import type { EvidenceItem } from "../../domain/answer/binding"
import type { Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"
import { assemblePack, retrieve, type EntityPeriod, type RetrievalDeps } from "./evidence"
import { AskCap } from "./attempts"
import { PlanSchema, callModel, checkTime, writeDraft, type AskContext, type ModelDeps } from "./model"
import type { AskJob } from "./store"

interface JobContext { workspaceId: Id<"ws">; jobId: Id<"job">; signal: AbortSignal }
type RunDeps = ModelDeps & RetrievalDeps
function event(db: SqlDbLike, ctx: JobContext, data: {now:string;stage:string;detail:unknown}) {
  const {now,stage,detail} = data
  db.prepare(`insert into job_event (workspace_id,job_id,seq,at,stage,detail_json)
    select ?,?,coalesce(max(seq),0)+1,?,?,? from job_event where workspace_id=? and job_id=?`)
    .run(ctx.workspaceId,ctx.jobId,now,stage,JSON.stringify(detail),ctx.workspaceId,ctx.jobId)
}

async function answerQuestion(deps: RunDeps, ctx: AskContext, includeSuspect: boolean) {
  const candidates = new Map<string,EvidenceItem>()
  let requested: EntityPeriod[] = []
  let query = ctx.question
  let draft: AnswerDraft = {sentences:[]}
  let capReached: CapName | undefined
  const pack = () => assemblePack([...candidates.values()],requested,includeSuspect)
  try {
    for (let round = 0; ; round++) {
      checkTime(deps,ctx)
      if (round >= deps.config.CS_ASK_MAX_RETRIEVAL_ROUNDS) throw new AskCap("retrieval_rounds")
      for (const i of await retrieve(deps,ctx.principal,{query,requestId:ctx.askId})) candidates.set(i.itemVersionId,i)
      await deps.writer.write((db) => { event(db,ctx,{now:deps.clock.now().toISOString(),stage:"ask.retrieved",detail:{count:pack().items.length}}) })
      const plan = await callModel(deps,ctx,{task:"plan",schema:PlanSchema,pack:pack()})
      const question = ctx.question.toLowerCase()
      requested = plan.requested.filter((r) => question.includes(r.entity.toLowerCase()) && question.includes(r.period.toLowerCase()))
      if (!plan.nextQuery) break
      query = plan.nextQuery
    }
    draft = await writeDraft(deps,ctx,pack())
  } catch (err) {
    if (!(err instanceof AskCap)) throw err
    capReached = err.cap
  }
  const evidence = pack()
  return releaseAnswer({askId:ctx.askId, question:ctx.question, coverage:evidence.coverage,capReached,
    verified:verifyDraft(draft,evidence,deps.settings)})
}

function finish(db: SqlDbLike, ctx: AskContext, result: {answer:ReleasedAnswer;now:string}) {
  const {answer,now} = result
  const state = answer.state === "answered" ? "completed" : answer.state
  const changed = db.prepare(`update ask set state=?,released_json=?,coverage_json=?,finished_at=?
    where workspace_id=? and id=? and state='running'`)
    .run(state,JSON.stringify(answer),JSON.stringify(answer.coverage),now,ctx.workspaceId,ctx.askId)
  if (!changed.changes) return
  for (const s of answer.sentences) event(db,ctx,{now,stage:"ask.claim",detail:{sentenceId:s.id}})
  event(db,ctx,{now,stage:state === "abstained" ? "ask.abstained" : "ask.completed",detail:{state}})
}

export async function runAsk(deps: RunDeps, job: JobContext, input: AskJob) {
  const row = await deps.writer.write((db) => {
    const data = db.prepare(`update ask set state='running' where workspace_id=? and id=? and state='queued'
      returning question,principal_json`).get(job.workspaceId,input.askId) as {question:string;principal_json:string}|undefined
    if (data) event(db,job,{now:deps.clock.now().toISOString(),stage:"ask.started",detail:{askId:input.askId}})
    return data
  })
  if (!row) return
  const principal = JSON.parse(row.principal_json, (key,v:unknown) => key === "scopes" && Array.isArray(v) ? new Set(v) : v) as Principal
  const timeout = AbortSignal.timeout(deps.config.CS_ASK_TIMEOUT_MS)
  const ctx: AskContext = {...job, signal:AbortSignal.any([job.signal,timeout]),askId:input.askId as Id<"ask">,principal,
    question:row.question,source:input.source,deadline:deps.clock.now().getTime()+deps.config.CS_ASK_TIMEOUT_MS}
  try {
    const answer = await answerQuestion(deps,ctx,input.includeSuspect)
    await deps.writer.write((db) => { finish(db,ctx,{answer,now:deps.clock.now().toISOString()}) })
  } catch {
    await deps.writer.write((db) => {
      const now = deps.clock.now().toISOString()
      const state = job.signal.aborted ? "canceled" : "failed"
      const changed = db.prepare("update ask set state=?,finished_at=? where workspace_id=? and id=? and state='running'")
        .run(state,now,ctx.workspaceId,ctx.askId)
      if (changed.changes) event(db,ctx,{now,stage:"ask.failed",detail:{state}})
    })
    throw new Error("Ask execution failed")
  }
}
