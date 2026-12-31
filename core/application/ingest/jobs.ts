import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import type { Stage2RunInput, Stage2RunResult } from "../extraction/stage2/run"
import type { WorkspaceScope } from "../ports/catalog"
import type { JobQueue } from "../ports/jobs"
import type { PublishService } from "../publish"
import {
  type ExtractVersionOutcome,
  runStage1ExtractPages,
  runStage1ExtractVersion,
  type Stage1Deps,
} from "./extract-stage1"
import type { IngestService, PreflightFinalizeOutcome } from "./inbox"
import type { PreflightJobPayload } from "./preflight"

export interface Stage1JobContext {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly attempt: number
  readonly leaseOwner: string
  readonly signal: AbortSignal
  readonly onProgress?: (info: { readonly done: number; readonly total: number }) => Promise<void> | void
  readonly onWarning?: (info: { readonly page: number; readonly code: string }) => Promise<void> | void
}

export interface PublishVersionJobPayload {
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly inboxItemId?: Id<"up"> | null
}

export interface PublishVersionJobOutcome {
  readonly status: "published" | "blocked" | "duplicate"
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly duplicateOfDocumentId?: Id<"doc">
}

export interface Stage1IngestJobsService {
  runPreflight(ctx: Stage1JobContext, payload: PreflightJobPayload): Promise<PreflightFinalizeOutcome & { readonly extractJobId?: Id<"job"> }>
  runExtractVersion(
    ctx: Stage1JobContext,
    payload: { readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv">; readonly inboxItemId?: Id<"up"> | null },
  ): Promise<ExtractVersionOutcome>
  runExtractPages(
    ctx: Stage1JobContext,
    payload: {
      readonly documentId: Id<"doc">
      readonly documentVersionId: Id<"dv">
      readonly pages: readonly number[]
      readonly inboxItemId?: Id<"up"> | null
      readonly force?: boolean
    },
  ): Promise<ExtractVersionOutcome>
  runPublishVersion(ctx: Stage1JobContext, payload: PublishVersionJobPayload): Promise<PublishVersionJobOutcome>
  markExtractFailed?(params: {
    readonly workspaceId: Id<"ws">
    readonly documentVersionId: Id<"dv">
    readonly inboxItemId?: Id<"up"> | null
  }): Promise<void>
}

export type SoakCrashHook = (jobType: string, attempt: number) => void

interface Stage1JobsDeps {
  readonly stage1: Stage1Deps
  readonly ingest: IngestService
  readonly publish: PublishService
  readonly jobs: JobQueue
  readonly clock: Clock
  readonly onJobAttempt?: SoakCrashHook
  readonly stage2?: (input: Stage2RunInput) => Promise<Stage2RunResult>
  readonly onLiveRetryComplete?: (params: {
    readonly scope: WorkspaceScope
    readonly documentId: Id<"doc">
    readonly documentVersionId: Id<"dv">
    readonly jobId: Id<"job">
    readonly refreshGeneration: string
  }) => Promise<void>
}

type PublishEnqueue = Parameters<Stage1Deps["store"]["enqueuePublishVersion"]>[0]

interface LiveRetryIndexRefreshInput {
  readonly deps: Stage1JobsDeps
  readonly ctx: Stage1JobContext
  readonly payload: { readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv"> }
  readonly refreshGeneration: string
}

async function refreshLiveRetryIndexIfNeeded(input: LiveRetryIndexRefreshInput): Promise<void> {
  const { deps, ctx, payload, refreshGeneration } = input
  if (!deps.onLiveRetryComplete) return
  const scope: WorkspaceScope = { workspaceId: ctx.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.jobId }
  await deps.onLiveRetryComplete({
    scope,
    documentId: payload.documentId,
    documentVersionId: payload.documentVersionId,
    jobId: ctx.jobId,
    refreshGeneration,
  })
}

async function runLiveRetryIndexBestEffort(input: LiveRetryIndexRefreshInput): Promise<void> {
  try {
    await refreshLiveRetryIndexIfNeeded(input)
  } catch {
    // Best-effort refresh on unwind so the primary error is not masked.
  }
}

async function handleStage2NonDone(params: {
  readonly deps: Stage1JobsDeps
  readonly ctx: Stage1JobContext
  readonly payload: { readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv">; readonly inboxItemId?: Id<"up"> | null }
  readonly deferred: PublishEnqueue | null
  readonly status: "canceled" | "budget"
}): Promise<void> {
  const { deps, ctx, payload, deferred, status } = params
  if (deferred === null) return
  const ctxRow = await deps.stage1.store.loadVersionContext(ctx.workspaceId, payload.documentVersionId)
  const inboxItemId = payload.inboxItemId ?? ctxRow?.inboxItemId ?? null
  if (status === "canceled") {
    await deps.stage1.store.markVersionFailed?.({
      workspaceId: ctx.workspaceId,
      documentVersionId: payload.documentVersionId,
      inboxItemId,
      nowIso: deps.clock.now().toISOString(),
    })
    return
  }
  await deps.stage1.store.markVersionNeedsReview({
    workspaceId: ctx.workspaceId,
    documentVersionId: payload.documentVersionId,
    inboxItemId,
    reason: "budget_exceeded",
    message: "Stage 2 stopped because the job budget was exceeded; re-approve with a higher budget to resume the remaining items",
    nowIso: deps.clock.now().toISOString(),
  })
}

// Stage 2 runs in the extract job after stage 1 stages the version and before the publish job is
// enqueued, so it spends the same job budget and a budget stop leaves the version in needs_review.
async function withStage2(
  deps: Stage1JobsDeps,
  ctx: Stage1JobContext,
  job: {
    readonly payload: { readonly documentId: Id<"doc">; readonly documentVersionId: Id<"dv">; readonly inboxItemId?: Id<"up"> | null }
    readonly pages: readonly number[] | undefined
    readonly runStage1: (stage1: Stage1Deps) => Promise<ExtractVersionOutcome>
  },
): Promise<ExtractVersionOutcome> {
  const { payload, pages, runStage1 } = job
  let refreshGeneration: string | null = null
  const trackedBaseStore: Stage1Deps["store"] = {
    ...deps.stage1.store,
    upsertLiveRetryPage: async (p) => {
      await deps.stage1.store.upsertLiveRetryPage(p)
      refreshGeneration ??= deps.stage1.idGen.next("job")
    },
  }
  const stage2 = deps.stage2
  let threw = false
  try {
    if (!stage2) {
      return await runStage1({ ...deps.stage1, store: trackedBaseStore })
    }
    const deferred: { job: PublishEnqueue | null } = { job: null }
    const outcome = await runStage1({
      ...deps.stage1,
      store: { ...trackedBaseStore, enqueuePublishVersion: (p) => { deferred.job = p; return Promise.resolve(ctx.jobId) } },
    })
    if (outcome.status !== "staged") return outcome
    const res = await stage2({ workspaceId: ctx.workspaceId, jobId: ctx.jobId, leaseOwner: ctx.leaseOwner, documentVersionId: payload.documentVersionId, signal: ctx.signal, pages })
    const stats = { status: outcome.status, pagesProcessed: outcome.pagesProcessed, pagesReused: outcome.pagesReused, gatewayCalls: outcome.gatewayCalls }
    if (res.status === "canceled" || res.status === "budget") {
      await handleStage2NonDone({ deps, ctx, payload, deferred: deferred.job, status: res.status })
      return { ...stats, status: res.status === "canceled" ? "canceled" : "needs_review" }
    }
    if (deferred.job === null) return stats
    return { ...stats, publishJobId: await deps.stage1.store.enqueuePublishVersion(deferred.job) }
  } catch (err) {
    threw = true
    throw err
  } finally {
    if (refreshGeneration !== null) {
      const refreshInput = { deps, ctx, payload, refreshGeneration }
      if (threw) {
        await runLiveRetryIndexBestEffort(refreshInput)
      } else {
        await refreshLiveRetryIndexIfNeeded(refreshInput)
      }
    }
  }
}

function maybeInjectCrash(deps: Stage1JobsDeps, jobType: string, attempt: number): void {
  deps.onJobAttempt?.(jobType, attempt)
  const envTarget = process.env.CS_SOAK_CRASH_JOB_TYPE
  if (envTarget && envTarget === jobType && attempt === 1) {
    throw Object.assign(new Error(`Injected soak crash on ${jobType} attempt 1`), {
      code: "soak_crash_injected",
      retryable: true,
    })
  }
}

async function executePreflightJob(
  deps: Stage1JobsDeps,
  ctx: Stage1JobContext,
  payload: PreflightJobPayload,
): Promise<PreflightFinalizeOutcome & { readonly extractJobId?: Id<"job"> }> {
  maybeInjectCrash(deps, "ingest.preflight", ctx.attempt)
  const outcome = await deps.ingest.runPreflightJob(
    { workspaceId: ctx.workspaceId, leaseOwner: ctx.leaseOwner, requestId: ctx.jobId },
    payload,
  )
  if (outcome.kind === "created" && outcome.inboxState === "queued" && outcome.documentVersionId) {
    if (outcome.extractJobId) {
      return { ...outcome, extractJobId: outcome.extractJobId }
    }
    const scope: WorkspaceScope = {
      workspaceId: ctx.workspaceId,
      actor: { kind: "system", component: "worker" },
      requestId: ctx.jobId,
    }
    const { job } = await deps.jobs.enqueue(scope, {
      type: "ingest.extract_version",
      priority: 10,
      idempotencyKey: `extract:${outcome.documentVersionId}`,
      payloadJson: JSON.stringify({
        documentId: outcome.documentId,
        documentVersionId: outcome.documentVersionId,
        inboxItemId: payload.inboxItemId,
      }),
      progressJson: JSON.stringify({
        documentId: outcome.documentId,
        versionId: outcome.documentVersionId,
      }),
      budgetMicros: outcome.budgetMicros,
    })
    return { ...outcome, extractJobId: job.id }
  }
  return outcome
}

async function executePublishJob(
  deps: Stage1JobsDeps,
  ctx: Stage1JobContext,
  payload: PublishVersionJobPayload,
): Promise<PublishVersionJobOutcome> {
  maybeInjectCrash(deps, "ingest.publish_version", ctx.attempt)
  const versionCtx = await deps.stage1.store.loadVersionContext(ctx.workspaceId, payload.documentVersionId)
  if (!versionCtx) {
    throw Object.assign(new Error(`Version ${payload.documentVersionId} not found`), { code: "not_found", retryable: false })
  }
  const inboxItemId = payload.inboxItemId ?? versionCtx.inboxItemId
  const existingDup = await deps.stage1.store.findOtherPublishedByPdfSha(
    ctx.workspaceId,
    payload.documentVersionId,
    versionCtx.pdfSha256,
  )
  if (existingDup) {
    await deps.stage1.store.markDuplicateAtPublishInTx({
      workspaceId: ctx.workspaceId,
      documentVersionId: payload.documentVersionId,
      inboxItemId,
      duplicateOfDocumentId: existingDup.documentId,
      nowIso: deps.clock.now().toISOString(),
    })
    return { status: "duplicate", documentId: payload.documentId, documentVersionId: payload.documentVersionId, duplicateOfDocumentId: existingDup.documentId }
  }

  const scope: WorkspaceScope = { workspaceId: ctx.workspaceId, actor: { kind: "system", component: "worker" }, requestId: ctx.jobId }
  const res = await deps.publish.publishVersion(scope, { documentVersionId: payload.documentVersionId, ownerId: ctx.leaseOwner })
  if (res.status === "published" && inboxItemId) {
    await deps.ingest.store.transitionInboxState({
      workspaceId: ctx.workspaceId,
      inboxItemId,
      nextState: "ready",
      nowIso: deps.clock.now().toISOString(),
    })
  }
  return { status: res.status, documentId: payload.documentId, documentVersionId: payload.documentVersionId }
}

export function createStage1IngestJobsService(deps: Stage1JobsDeps): Stage1IngestJobsService {
  return {
    runPreflight: (ctx, payload) => executePreflightJob(deps, ctx, payload),
    runExtractVersion: (ctx, payload) => {
      maybeInjectCrash(deps, "ingest.extract_version", ctx.attempt)
      return withStage2(deps, ctx, {
        payload, pages: undefined,
        runStage1: (stage1) => runStage1ExtractVersion(stage1, {
          workspaceId: ctx.workspaceId, jobId: ctx.jobId, leaseOwner: ctx.leaseOwner,
          documentId: payload.documentId, documentVersionId: payload.documentVersionId,
          inboxItemId: payload.inboxItemId, signal: ctx.signal,
          onProgress: ctx.onProgress, onWarning: ctx.onWarning,
        }),
      })
    },
    runExtractPages: (ctx, payload) => {
      maybeInjectCrash(deps, "ingest.extract_pages", ctx.attempt)
      return withStage2(deps, ctx, {
        payload, pages: payload.pages,
        runStage1: (stage1) => runStage1ExtractPages(stage1, {
          workspaceId: ctx.workspaceId, jobId: ctx.jobId, leaseOwner: ctx.leaseOwner,
          documentId: payload.documentId, documentVersionId: payload.documentVersionId,
          inboxItemId: payload.inboxItemId, pages: payload.pages, force: payload.force ?? true, signal: ctx.signal,
          onProgress: ctx.onProgress, onWarning: ctx.onWarning,
        }),
      })
    },
    runPublishVersion: (ctx, payload) => executePublishJob(deps, ctx, payload),
    markExtractFailed: async ({ workspaceId, documentVersionId, inboxItemId }) => {
      const ctxRow = await deps.stage1.store.loadVersionContext(workspaceId, documentVersionId)
      await deps.stage1.store.markVersionFailed?.({
        workspaceId,
        documentVersionId,
        inboxItemId: inboxItemId ?? ctxRow?.inboxItemId ?? null,
        nowIso: deps.clock.now().toISOString(),
      })
    },
  }
}
