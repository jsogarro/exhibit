import type { PlannerClarification } from "../../domain/answer/plan.schema"
import type { EvidenceItem, EvidencePack, EvidencePageSpan, PageTextCoverageSummary } from "../../domain/answer/binding"
import type { BoundedConversationContext } from "../../domain/chat/context"
import { validatePlannedNextQuery, validatePlannedRequests } from "../../domain/chat/follow-up"
import type { SqlDbLike } from "../deletion/types"
import { AskCap } from "./attempts"
import { assembleCombinedPack, assemblePack, retrieve, type EntityPeriod, type RetrievalDeps } from "./evidence"
import { PlanSchema, callModel, checkTime, type AskContext, type ModelDeps } from "./model"
import { retrievePageSpans, summarizePinnedPageTextCoverage } from "./page-evidence"

type RunDeps = ModelDeps & RetrievalDeps

export function recordAskEvent(
  db: SqlDbLike,
  ctx: { readonly workspaceId: string; readonly jobId: string },
  data: { readonly now: string; readonly stage: string; readonly detail: unknown },
): void {
  db.prepare(
    `insert into job_event (workspace_id,job_id,seq,at,stage,detail_json)
     select ?,?,coalesce(max(seq),0)+1,?,?,? from job_event where workspace_id=? and job_id=?`,
  ).run(ctx.workspaceId, ctx.jobId, data.now, data.stage, JSON.stringify(data.detail), ctx.workspaceId, ctx.jobId)
}

export function buildAskEvidencePack(params: {
  readonly isConversation: boolean
  readonly candidates: ReadonlyMap<string, EvidenceItem>
  readonly spanCandidates: ReadonlyMap<string, EvidencePageSpan>
  readonly requested: readonly EntityPeriod[]
  readonly includeSuspect: boolean
  readonly pageTextCoverage?: PageTextCoverageSummary
}): EvidencePack {
  const items = [...params.candidates.values()]
  if (!params.isConversation) return assemblePack(items, params.requested, params.includeSuspect)
  return assembleCombinedPack({
    items,
    requested: params.requested,
    includeSuspect: params.includeSuspect,
    pageSpans: [...params.spanCandidates.values()],
    ...(params.pageTextCoverage ? { pageTextCoverage: params.pageTextCoverage } : {}),
  })
}

function collectScopeTexts(
  ctx: AskContext,
  items: readonly EvidenceItem[],
  pageSpans: readonly EvidencePageSpan[] = [],
): readonly string[] {
  const labels = ctx.conversationDispatch ? [...ctx.conversationDispatch.loadPinnedScopeLabels()] : []
  for (const item of items) {
    labels.push(item.title, ...item.documentEntities)
    for (const v of item.values) {
      labels.push(...v.headers)
      if (v.period) labels.push(v.period)
    }
  }
  for (const span of pageSpans) {
    labels.push(span.documentTitle)
    if (span.editionPeriod) labels.push(span.editionPeriod)
  }
  return labels
}

function resolvePlannedRequested(params: {
  readonly ctx: AskContext
  readonly context: BoundedConversationContext
  readonly planned: readonly EntityPeriod[]
  readonly items: readonly EvidenceItem[]
  readonly pageSpans?: readonly EvidencePageSpan[]
}): EntityPeriod[] {
  const { ctx, context, planned, items, pageSpans } = params
  if (!ctx.conversationDispatch) {
    const qLower = ctx.question.toLowerCase()
    return planned.filter((r) => qLower.includes(r.entity.toLowerCase()) && qLower.includes(r.period.toLowerCase()))
  }
  return [
    ...validatePlannedRequests({
      question: ctx.question,
      context,
      planned,
      scopeTexts: collectScopeTexts(ctx, items, pageSpans),
    }).validated,
  ]
}

function resolveNextQuery(ctx: AskContext, nextQuery: string | null): string | null {
  if (!ctx.conversationDispatch) return nextQuery
  return validatePlannedNextQuery({ question: ctx.question, nextQuery }).nextQuery
}

async function fetchRoundEvidence(params: {
  readonly deps: RunDeps
  readonly ctx: AskContext
  readonly query: string
  readonly candidates: Map<string, EvidenceItem>
  readonly spanCandidates: Map<string, EvidencePageSpan>
}): Promise<PageTextCoverageSummary | undefined> {
  const { deps, ctx, query, candidates, spanCandidates } = params
  const allowedVersionIds = ctx.conversationDispatch?.checkScopeAndFence()
  const hits = await retrieve(deps, ctx.principal, { query, requestId: ctx.askId, allowedVersionIds })
  for (const i of hits) candidates.set(i.itemVersionId, i)
  if (!ctx.conversationDispatch) return undefined

  const spanHits = await retrievePageSpans(deps, ctx.principal, { query, requestId: ctx.askId, allowedVersionIds })
  for (const s of spanHits) spanCandidates.set(s.spanId, s)
  return allowedVersionIds ? summarizePinnedPageTextCoverage(deps, ctx.workspaceId, allowedVersionIds) : undefined
}

async function recordRetrievedAndPlan(params: {
  readonly deps: RunDeps
  readonly ctx: AskContext
  readonly context: BoundedConversationContext
  readonly pack: EvidencePack
  readonly isConversation: boolean
}): Promise<{
  readonly requested: EntityPeriod[]
  readonly clarification: PlannerClarification | null
  readonly nextQuery: string | null
}> {
  const { deps, ctx, context, pack, isConversation } = params
  await deps.writer.write((db) => {
    const detail = isConversation
      ? { count: pack.items.length, spanCount: pack.pageSpans?.length ?? 0 }
      : { count: pack.items.length }
    recordAskEvent(db, ctx, { now: deps.clock.now().toISOString(), stage: "ask.retrieved", detail })
  })
  const plan = await callModel(deps, ctx, { task: "plan", schema: PlanSchema, pack })
  const requested = resolvePlannedRequested({
    ctx,
    context,
    planned: plan.requested,
    items: pack.items,
    pageSpans: pack.pageSpans,
  })
  if (plan.clarification) return { requested, clarification: plan.clarification, nextQuery: null }
  return { requested, clarification: null, nextQuery: resolveNextQuery(ctx, plan.nextQuery) }
}

export async function runRetrievalAndPlanLoop(params: {
  readonly deps: RunDeps
  readonly ctx: AskContext
  readonly context: BoundedConversationContext
  readonly initialQuery: string
  readonly includeSuspect: boolean
}): Promise<{
  readonly candidates: Map<string, EvidenceItem>
  readonly spanCandidates: Map<string, EvidencePageSpan>
  readonly requested: EntityPeriod[]
  readonly pageTextCoverage?: PageTextCoverageSummary
  readonly plannerClarification: PlannerClarification | null
}> {
  const { deps, ctx, context, includeSuspect } = params
  const candidates = new Map<string, EvidenceItem>()
  const spanCandidates = new Map<string, EvidencePageSpan>()
  let requested: EntityPeriod[] = []
  let pageTextCoverage: PageTextCoverageSummary | undefined
  let plannerClarification: PlannerClarification | null = null
  let query = params.initialQuery
  const isConversation = Boolean(ctx.conversationDispatch)

  for (let round = 0; ; round++) {
    checkTime(deps, ctx)
    if (round >= deps.config.CS_ASK_MAX_RETRIEVAL_ROUNDS) throw new AskCap("retrieval_rounds")
    pageTextCoverage = (await fetchRoundEvidence({ deps, ctx, query, candidates, spanCandidates })) ?? pageTextCoverage
    const pack = buildAskEvidencePack({
      isConversation,
      candidates,
      spanCandidates,
      requested,
      includeSuspect,
      pageTextCoverage,
    })
    const step = await recordRetrievedAndPlan({ deps, ctx, context, pack, isConversation })
    requested = step.requested
    if (step.clarification) {
      plannerClarification = step.clarification
      break
    }
    if (!step.nextQuery) break
    query = step.nextQuery
  }
  return {
    candidates,
    spanCandidates,
    requested,
    ...(pageTextCoverage ? { pageTextCoverage } : {}),
    plannerClarification,
  }
}
