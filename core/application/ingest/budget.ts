import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"
import type { UsageMeter, UsageReservation } from "../ports/gateway"
import { IngestError } from "./inbox"

export class Stage1BudgetExceededError extends Error {
  readonly code = "budget_exceeded"
  readonly retryable = false
  readonly remainingMicros: number

  constructor(remainingMicros: number) {
    super(`Job budget exceeded (remaining ${String(remainingMicros)} micros)`)
    this.name = "Stage1BudgetExceededError"
    this.remainingMicros = remainingMicros
  }
}

export async function reserveStage1PageCall(params: {
  readonly meter: UsageMeter
  readonly principal: Principal
  readonly jobId: Id<"job">
  readonly estimateMicros: number
}): Promise<UsageReservation> {
  const res = await params.meter.reserve(
    params.principal,
    params.jobId,
    "extract.page.detect",
    params.estimateMicros,
  )
  if (!res.ok) {
    throw new Stage1BudgetExceededError(res.remainingMicros)
  }
  return res.reservation
}

export interface VersionControlTarget {
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly state: string
  readonly pageCount: number | null
  readonly publishBlockersJson: string | null
  readonly inboxItemId: Id<"up"> | null
  readonly inboxState?: string | null
  readonly budgetMicros: number | null
}

export interface RetryVersionResult {
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly jobId: Id<"job">
  readonly pages: readonly number[] | null
  readonly state: "queued"
}

export interface CancelVersionResult {
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly canceledJobs: number
  readonly state: "canceled"
}

export interface ReapproveVersionResult {
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly jobId: Id<"job">
  readonly budgetMicros: number
  readonly state: "queued"
}

export interface VersionControlStore {
  getVersionTarget(
    workspaceId: Id<"ws">,
    documentId: Id<"doc">,
    versionId: Id<"dv">,
  ): Promise<VersionControlTarget | null>
  enqueueRetryInTx(
    scope: WorkspaceScope,
    params: {
      readonly documentId: Id<"doc">
      readonly versionId: Id<"dv">
      readonly inboxItemId: Id<"up"> | null
      readonly pages: readonly number[] | null
      readonly nowIso: string
    },
  ): Promise<Id<"job">>
  cancelVersionJobsInTx(
    scope: WorkspaceScope,
    params: {
      readonly documentId: Id<"doc">
      readonly versionId: Id<"dv">
      readonly inboxItemId: Id<"up"> | null
      readonly nowIso: string
    },
  ): Promise<number>
  reapproveVersionInTx(
    scope: WorkspaceScope,
    params: {
      readonly documentId: Id<"doc">
      readonly versionId: Id<"dv">
      readonly inboxItemId: Id<"up"> | null
      readonly budgetMicros: number
      readonly approvedBy: Id<"usr"> | null
      readonly nowIso: string
    },
  ): Promise<Id<"job">>
}

export interface VersionControlService {
  retry(
    principal: Principal,
    input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly pages?: readonly number[] },
    ctx: { readonly requestId: string },
  ): Promise<RetryVersionResult>
  cancel(
    principal: Principal,
    input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> },
    ctx: { readonly requestId: string },
  ): Promise<CancelVersionResult>
  reapprove(
    principal: Principal,
    input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly budgetMicros: number },
    ctx: { readonly requestId: string },
  ): Promise<ReapproveVersionResult>
}

function userIdFromPrincipal(principal: Principal): Id<"usr"> | null {
  if (principal.kind === "user" || principal.kind === "apiKey") return principal.userId
  if (principal.kind === "system") return principal.actAs.userId
  return null
}

const INELIGIBLE_RETRY_VERSION_STATES = new Set(["received", "rejected", "superseded"])
const INELIGIBLE_RETRY_INBOX_STATES = new Set(["needs_approval", "canceled", "rejected", "duplicate"])

export function isRetryEligibleTarget(target: {
  readonly state: string
  readonly publishBlockersJson: string | null
  readonly inboxState?: string | null
  readonly budgetMicros: number | null
}): boolean {
  if (INELIGIBLE_RETRY_VERSION_STATES.has(target.state)) return false
  if (target.inboxState && INELIGIBLE_RETRY_INBOX_STATES.has(target.inboxState)) return false
  if (target.state === "staged" && Boolean(target.publishBlockersJson?.includes("budget_exceeded"))) return false
  return target.budgetMicros !== null && target.budgetMicros > 0
}

function isNeedsReviewTarget(target: VersionControlTarget): boolean {
  if (target.state === "received") return true
  if (target.state !== "staged" || !target.publishBlockersJson) return false
  return target.publishBlockersJson.includes("budget_exceeded")
}

interface VersionControlDeps {
  readonly store: VersionControlStore
  readonly clock: Clock
  readonly maxMicrosPerDocument: number
}

async function retryVersionOp(params: {
  readonly deps: VersionControlDeps
  readonly principal: Principal
  readonly input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly pages?: readonly number[] }
  readonly ctx: { readonly requestId: string }
}): Promise<RetryVersionResult> {
  const { deps, principal, input, ctx } = params
  const scope = toWorkspaceScope(principal, ctx.requestId)
  const target = await deps.store.getVersionTarget(scope.workspaceId, input.documentId, input.versionId)
  if (!target) throw new IngestError({ status: 404, code: "not_found", title: "Document version not found" })
  if (!isRetryEligibleTarget(target)) {
    throw new IngestError({
      status: 409,
      code: "conflict",
      title: "Document version is not eligible for retry",
      detail: "Approve or re-approve this version before starting extraction",
    })
  }
  const uniquePages = input.pages ? Array.from(new Set(input.pages)).toSorted((a, b) => a - b) : null
  if (uniquePages && target.state !== "published" && target.state !== "staged") {
    throw new IngestError({
      status: 409,
      code: "conflict",
      title: "Page-specific retry requires a staged or published version",
      detail: "Run a full retry on this version before retrying individual pages",
    })
  }
  const pageCount = target.pageCount
  if (uniquePages && pageCount !== null) {
    const outOfRange = uniquePages.find((p) => p < 1 || p > pageCount)
    if (outOfRange !== undefined) {
      throw new IngestError({
        status: 400,
        code: "invalid_parameter",
        title: `Page ${String(outOfRange)} is outside document page range 1..${String(pageCount)}`,
      })
    }
  }
  const jobId = await deps.store.enqueueRetryInTx(scope, {
    documentId: target.documentId,
    versionId: target.versionId,
    inboxItemId: target.inboxItemId,
    pages: uniquePages,
    nowIso: deps.clock.now().toISOString(),
  })
  return { documentId: target.documentId, versionId: target.versionId, jobId, pages: uniquePages, state: "queued" }
}

async function cancelVersionOp(params: {
  readonly deps: VersionControlDeps
  readonly principal: Principal
  readonly input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> }
  readonly ctx: { readonly requestId: string }
}): Promise<CancelVersionResult> {
  const { deps, principal, input, ctx } = params
  const scope = toWorkspaceScope(principal, ctx.requestId)
  const target = await deps.store.getVersionTarget(scope.workspaceId, input.documentId, input.versionId)
  if (!target) throw new IngestError({ status: 404, code: "not_found", title: "Document version not found" })
  const canceledJobs = await deps.store.cancelVersionJobsInTx(scope, {
    documentId: target.documentId,
    versionId: target.versionId,
    inboxItemId: target.inboxItemId,
    nowIso: deps.clock.now().toISOString(),
  })
  return { documentId: target.documentId, versionId: target.versionId, canceledJobs, state: "canceled" }
}

async function reapproveVersionOp(params: {
  readonly deps: VersionControlDeps
  readonly principal: Principal
  readonly input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly budgetMicros: number }
  readonly ctx: { readonly requestId: string }
}): Promise<ReapproveVersionResult> {
  const { deps, principal, input, ctx } = params
  const scope = toWorkspaceScope(principal, ctx.requestId)
  const target = await deps.store.getVersionTarget(scope.workspaceId, input.documentId, input.versionId)
  if (!target) throw new IngestError({ status: 404, code: "not_found", title: "Document version not found" })
  if (!isNeedsReviewTarget(target)) {
    throw new IngestError({ status: 409, code: "conflict", title: "Document version is not awaiting budget re-approval" })
  }
  if (input.budgetMicros <= 0 || input.budgetMicros > deps.maxMicrosPerDocument) {
    throw new IngestError({ status: 422, code: "approval_ceiling_exceeded", title: "Budget exceeds maximum approvable spend per document" })
  }
  const jobId = await deps.store.reapproveVersionInTx(scope, {
    documentId: target.documentId,
    versionId: target.versionId,
    inboxItemId: target.inboxItemId,
    budgetMicros: input.budgetMicros,
    approvedBy: userIdFromPrincipal(principal),
    nowIso: deps.clock.now().toISOString(),
  })
  return { documentId: target.documentId, versionId: target.versionId, jobId, budgetMicros: input.budgetMicros, state: "queued" }
}

export function createVersionControlService(deps: VersionControlDeps): VersionControlService {
  return {
    retry: (principal, input, ctx) => retryVersionOp({ deps, principal, input, ctx }),
    cancel: (principal, input, ctx) => cancelVersionOp({ deps, principal, input, ctx }),
    reapprove: (principal, input, ctx) => reapproveVersionOp({ deps, principal, input, ctx }),
  }
}
