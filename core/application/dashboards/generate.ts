import { z } from "zod"
import { bindWidget, type BindingEvidence } from "../../domain/dashboards/binder"
import { placement, presetSchema } from "../../domain/dashboards/layout"
import type { Widget } from "../../domain/dashboards/definition.schema"
import type { Id } from "../../domain/ids"
import { AskCap } from "../ask/attempts"
import { toWorkspaceScope, type Principal, type LocalUserPrincipal } from "../local/principal"
import type { SearchService } from "../search/service"
import { assertTime, modelStep, preview, type ModelDeps, type RunContext } from "./model"
import { DashboardError, finishWrite } from "./repository"
import { createDashboardStore, type DashboardDeps } from "./service"

const planSchema = z.strictObject({ query: z.string().min(1).max(300), requestedWidgets: z.number().int().positive(), nextQuery: z.string().min(1).max(300).nullable(), preset: presetSchema.default("grid-2") })
const bindings = z.strictObject({ widgets: z.array(z.unknown()) })
type Dependencies = ModelDeps & DashboardDeps & { search: SearchService }
interface Candidate extends BindingEvidence { title: string; edition: string | null }
export interface GenerateJob { prompt: string; owner: LocalUserPrincipal }

async function candidates(deps: Dependencies, ctx: RunContext, query: string) {
  const result = await deps.search.search(ctx.principal,{ q: query, mode: "keyword",limit: 12 },{ requestId: ctx.jobId })
  const found: Candidate[] = []
  const ws = toWorkspaceScope(ctx.principal,ctx.jobId).workspaceId
  for (const hit of result.data) {
    const live = deps.writer.readOnly(db => db.prepare(`select 1 from item_version iv join document d on d.workspace_id=iv.workspace_id and d.published_version_id=iv.document_version_id
      where iv.workspace_id=? and iv.id=? and iv.acl_scope='workspace' and iv.status='live' and d.deleted_at is null and iv.crop_sha256 is not null`).get(ws,hit.itemVersionId))
    if (!live) continue
    const data = await deps.itemData.getItemData(ctx.principal,hit.itemId,{versionId: hit.itemVersionId})
    if (data) found.push({ itemId: hit.itemId,kind: data.kind,entitled: true,series: data.chart?.series.map(s => s.name) ?? [],title: data.title,edition: hit.documentTitle })
  }
  return found
}

interface GenerationState { evidence: Map<string,Candidate>; rounds: number; requested: number; widgets: Widget[] }
function capReason(error: unknown) {
  if (!(error instanceof AskCap)) throw error
  return error.cap
}
async function retrievePlan(deps: Dependencies, ctx: RunContext) {
  const state: GenerationState = { evidence: new Map(),rounds: 0,requested: 0,widgets: [] }
  let next = ctx
  try {
    for (;;) {
      const plan = await modelStep(deps,next,{ step: "plan",schema: planSchema,evidence: [...state.evidence.values()] })
      state.requested = plan.requestedWidgets
      if (state.requested > deps.config.CS_DASHBOARD_MAX_WIDGETS) return { state,cap: "widgets" } as const
      const hits = await candidates(deps,ctx,plan.query)
      for (const hit of hits) state.evidence.set(hit.itemId,hit)
      state.rounds++
      if (!plan.nextQuery) return { state,preset: plan.preset } as const
      if (state.rounds >= deps.config.CS_DASHBOARD_MAX_ROUNDS) return { state,cap: "retrieval_rounds" } as const
      next = { ...ctx,prompt: ctx.prompt + "\nNext query: " + plan.nextQuery }
    }
  } catch (error) {
    return { state,cap: capReason(error) } as const
  }
}

function placeWidgets(state: GenerationState, rawWidgets: readonly unknown[], preset: z.infer<typeof presetSchema>) {
  const refs = [...state.evidence.values()]
  for (const raw of rawWidgets) {
    if (!raw || typeof raw !== "object" || ["x","y","w","h"].some(k => k in raw)) continue
    const widget = bindWidget({ ...raw,...placement(preset,state.widgets.length) },refs)
    if (widget && !state.widgets.some(w => w.id === widget.id)) state.widgets.push(widget)
    if (state.widgets.length === state.requested) break
  }
}

async function assemble(deps: Dependencies, ctx: RunContext) {
  const plan = await retrievePlan(deps,ctx)
  const { state } = plan
  let capReached: string | undefined
  try {
    if (plan.cap) capReached = plan.cap
    else {
      const output = await modelStep(deps,ctx,{ step: "bind", schema: bindings, evidence: [...state.evidence.values()] })
      if (output.widgets.length > deps.config.CS_DASHBOARD_MAX_WIDGETS) capReached = "widgets"
      else placeWidgets(state,output.widgets,plan.preset)
    }
  } catch (error) {
    capReached = capReason(error)
  }
  const { widgets,requested,rounds } = state
  const coverageNote = widgets.length < requested ? `Covered ${String(widgets.length)} of ${String(requested)} requested widgets.` : undefined
  return { widgets,rounds,capReached,coverageNote }
}

export function createDashboardService(deps: Dependencies) {
  const store = createDashboardStore(deps)
  return { ...store, preview: (p: Principal,budget?: number) => preview(deps,p,budget),
    start(p: Principal,input: { prompt: string; budgetMicros?: number },requestId: string) {
      const user = p.kind === "system" ? p.actAs : p
      if (user.kind === "share") throw new DashboardError("missing")
      const owner: LocalUserPrincipal = { kind: "user", via: "local", role: user.role, workspaceId: user.workspaceId, userId: user.userId }
      const budget = preview(deps,p,input.budgetMicros).ceilingMicros
      const jobId = deps.idGen.next("job"), now = deps.clock.now().toISOString()
      return deps.writer.unitOfWork(async db => {
        db.prepare(`insert into job(workspace_id,id,type,state,run_after,max_attempts,idempotency_key,payload_json,budget_micros,created_at,updated_at)
          values(?,?,'dashboard.generate','queued',?,1,?,?,?,?,?)`).run(owner.workspaceId,jobId,now,jobId,JSON.stringify({prompt: input.prompt,owner}),budget,now,now)
        return finishWrite(db,deps,{ p,requestId, action: "dashboard.generate",id: jobId,status: 202,body: { jobId } })
      })
    },
    async run(context: { jobId: Id<"job">; workspaceId: Id<"ws">; signal: AbortSignal },job: GenerateJob) {
      const { jobId,workspaceId: ws,signal } = context
      if (job.owner.workspaceId !== ws) throw new DashboardError("invalid")
      const timeoutMs = 90_000
      const ctx = { jobId,principal: job.owner,prompt: job.prompt,signal: AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]),deadline: deps.clock.now().getTime()+timeoutMs }
      const { widgets,...summary } = await assemble(deps,ctx)
      if (summary.capReached !== "wall_clock") assertTime(deps,ctx)
      const view = await store.create(job.owner,jobId,{ title: job.prompt.slice(0,120), definition: {widgets,coverageNote: summary.coverageNote}, origin: "prompt" })
      return { dashboardId: view.id,...summary }
    },
  }
}
export type DashboardService = ReturnType<typeof createDashboardService>
