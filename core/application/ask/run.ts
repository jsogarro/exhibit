import type { AnswerDraft, ChatAnswerDraft } from "../../domain/answer/draft.schema"
import { releaseAnswer, type CapName, type ReleasedAnswer } from "../../domain/answer/release"
import { verifyDraft } from "../../domain/answer/verifier"
import type {
  ClarificationNeed,
  EvidenceItem,
  EvidencePageSpan,
  PageTextCoverageSummary,
} from "../../domain/answer/binding"
import { emptyConversationContext } from "../../domain/chat/context"
import {
  detectScopeAmbiguity,
  enforceConversationPeriodGuard,
  resolveFollowUpRetrievalQuery,
} from "../../domain/chat/follow-up"
import type { Id } from "../../domain/ids"
import { createConversationDispatchRuntime } from "../chat/dispatch-lifecycle"
import { toWorkspaceScope, type Principal } from "../local/principal"
import { AskCap } from "./attempts"
import type { EntityPeriod, RetrievalDeps } from "./evidence"
import { resolveVerifiedExhibits } from "./exhibits"
import { writeDraft, type AskContext, type ModelDeps } from "./model"
import {
  checkInactiveAskOutcome,
  finishAskInDb,
  markAskFailedInDb,
  nonRetryableAskError,
  startAskInDb,
  type AskRunJobContext,
  type AskRunOutcome,
} from "./run-lifecycle"
import { buildAskEvidencePack, runRetrievalAndPlanLoop } from "./run-plan"
import { resolveSpanHighlightsForVerifiedDraft } from "./span-geometry"
import type { AskJob } from "./store"

export type { AskRunJobContext, AskRunOutcome }
type RunDeps = ModelDeps & RetrievalDeps

async function answerQuestion(deps: RunDeps, ctx: AskContext, includeSuspect: boolean) {
  const context = ctx.conversationDispatch
    ? ctx.conversationDispatch.loadBoundedContext(includeSuspect)
    : emptyConversationContext()
  const runCtx: AskContext = ctx.conversationDispatch ? { ...ctx, conversationContext: context } : ctx
  const followUp = ctx.conversationDispatch
    ? resolveFollowUpRetrievalQuery(ctx.question, context)
    : { retrievalQuery: ctx.question, usedPriorContext: false, explicitPeriods: [] as readonly string[], inheritedTopics: [] as readonly string[] }

  let candidates = new Map<string, EvidenceItem>()
  let spanCandidates = new Map<string, EvidencePageSpan>()
  let requested: EntityPeriod[] = []
  let pageTextCoverage: PageTextCoverageSummary | undefined
  let draft: AnswerDraft | ChatAnswerDraft = { sentences: [] }
  let clarification: ClarificationNeed | null = null
  let capReached: CapName | undefined
  const buildEvidence = () =>
    buildAskEvidencePack({
      isConversation: Boolean(ctx.conversationDispatch),
      candidates,
      spanCandidates,
      requested,
      includeSuspect,
      pageTextCoverage,
    })
  try {
    const planned = await runRetrievalAndPlanLoop({
      deps,
      ctx: runCtx,
      context,
      initialQuery: followUp.retrievalQuery,
      includeSuspect,
    })
    candidates = planned.candidates
    spanCandidates = planned.spanCandidates
    requested = planned.requested
    pageTextCoverage = planned.pageTextCoverage
    const evidence = buildEvidence()
    clarification = ctx.conversationDispatch
      ? detectScopeAmbiguity({
          question: ctx.question,
          context,
          items: evidence.items,
          pageSpans: evidence.pageSpans,
          plannerClarification: planned.plannerClarification,
        })
      : null
    if (!clarification) draft = await writeDraft(deps, runCtx, evidence)
  } catch (err) {
    if (!(err instanceof AskCap)) throw err
    capReached = err.cap
  }
  const evidence = buildEvidence()
  const rawVerified = verifyDraft(draft, evidence, deps.settings)
  const verified = ctx.conversationDispatch
    ? enforceConversationPeriodGuard(rawVerified, followUp.explicitPeriods).verified
    : rawVerified

  if (!ctx.conversationDispatch) {
    return releaseAnswer({
      askId: ctx.askId,
      question: ctx.question,
      coverage: evidence.coverage,
      requestedPairs: requested,
      capReached,
      verified,
      clarification,
    })
  }

  const allowedVersionIds = ctx.conversationDispatch.checkScopeAndFence()
  const scope = toWorkspaceScope(ctx.principal, ctx.askId)
  const spanHighlights = await resolveSpanHighlightsForVerifiedDraft(
    { writer: deps.writer, blobs: deps.blobs, pdf: deps.pdf },
    { workspaceId: ctx.workspaceId, scope, verified },
  )
  const { exhibits, exhibitCoverage } = await resolveVerifiedExhibits(
    { writer: deps.writer, blobs: deps.blobs, hasher: deps.hasher },
    {
      workspaceId: ctx.workspaceId,
      scope,
      question: ctx.question,
      draft,
      pack: evidence,
      includeSuspect,
      allowedVersionIds,
      conversationId: ctx.conversationDispatch.conversationId,
    },
  )
  return releaseAnswer({
    askId: ctx.askId,
    question: ctx.question,
    coverage: evidence.coverage,
    requestedPairs: requested,
    capReached,
    verified,
    clarification,
    spanHighlights,
    ...(exhibits.length > 0 || exhibitCoverage ? { exhibits } : {}),
    ...(exhibitCoverage ? { exhibitCoverage } : {}),
  })
}

function parseStoredPrincipal(raw: string): Principal {
  return JSON.parse(raw, (key, v: unknown) => (key === "scopes" && Array.isArray(v) ? new Set(v) : v)) as Principal
}

function buildConversationDispatch(
  deps: RunDeps,
  job: AskRunJobContext,
  params: { readonly input: AskJob; readonly principal: Principal },
) {
  const { input, principal } = params
  if (!input.conversationId || !input.turnId || !deps.chat) return
  return createConversationDispatchRuntime(
    { writer: deps.writer, clock: deps.clock, idGen: deps.idGen, hasher: deps.hasher, meter: deps.meter, chat: deps.chat },
    {
      workspaceId: job.workspaceId,
      jobId: job.jobId,
      askId: input.askId as Id<"ask">,
      conversationId: input.conversationId,
      turnId: input.turnId,
      principal,
      lease: job.lease,
    },
  )
}

async function executeStartedAsk(
  deps: RunDeps,
  ctx: AskContext,
  params: { readonly job: AskRunJobContext; readonly includeSuspect: boolean },
): Promise<AskRunOutcome> {
  let answer: ReleasedAnswer
  try {
    answer = await answerQuestion(deps, ctx, params.includeSuspect)
  } catch (err) {
    const failOutcome = await deps.writer.write((db) =>
      markAskFailedInDb(db, { ctx, job: params.job, err, now: deps.clock.now().toISOString() }),
    )
    if (failOutcome !== "failed") return { status: failOutcome }
    throw err instanceof Error ? err : new Error("Ask execution failed")
  }
  const finishOutcome = await deps.writer.write((db) => finishAskInDb(db, ctx, { answer, now: deps.clock.now().toISOString() }))
  if (finishOutcome?.status === "failed") throw nonRetryableAskError(finishOutcome.code, finishOutcome.message)
  return finishOutcome
}

export async function runAsk(deps: RunDeps, job: AskRunJobContext, input: AskJob): Promise<AskRunOutcome> {
  const peek = deps.writer.readOnly((db) =>
    db
      .prepare("select state, question, principal_json from ask where workspace_id=? and id=?")
      .get(job.workspaceId, input.askId) as { state: string; question: string; principal_json: string } | undefined,
  )
  const hasConversation = Boolean(input.conversationId && input.turnId)
  if (peek?.state !== "queued") {
    return checkInactiveAskOutcome(deps.writer, { job, nowIso: deps.clock.now().toISOString(), hasConversation })
  }
  const principal = parseStoredPrincipal(peek.principal_json)
  const conversationDispatch = buildConversationDispatch(deps, job, { input, principal })

  const startOutcome = await deps.writer.write((db) =>
    startAskInDb(db, { job, input, nowIso: deps.clock.now().toISOString(), conversationDispatch }),
  )
  if (startOutcome.status === "failed") throw nonRetryableAskError(startOutcome.code, startOutcome.message)
  if (startOutcome.status === "lease_lost" || startOutcome.status === "canceled") return { status: startOutcome.status }
  if (startOutcome.status !== "started") return undefined

  const timeout = AbortSignal.timeout(deps.config.CS_ASK_TIMEOUT_MS)
  const ctx: AskContext = {
    ...job,
    signal: AbortSignal.any([job.signal, timeout]),
    askId: input.askId as Id<"ask">,
    principal,
    question: peek.question,
    source: input.source,
    deadline: deps.clock.now().getTime() + deps.config.CS_ASK_TIMEOUT_MS,
    ...(conversationDispatch ? { conversationDispatch } : {}),
  }
  return executeStartedAsk(deps, ctx, { job, includeSuspect: input.includeSuspect })
}
