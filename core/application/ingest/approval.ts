import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import { computeBudgetMicros } from "../../domain/ingest/estimate"
import type { InboxState } from "../../domain/ingest/inbox-state"
import type { WorkspaceScope } from "../ports/catalog"
import { IngestError } from "./inbox"

export interface ApprovalTarget {
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly inboxItemId: Id<"up"> | null
  readonly inboxState: InboxState | null
  readonly versionState: string
  readonly costMicrosHigh: number
  readonly costMicrosLow: number
}

export interface ApprovalResult {
  readonly jobId: Id<"job">
  readonly budgetMicros: number
  readonly state: "queued"
}

export interface ApprovalStore {
  getTarget(workspaceId: Id<"ws">, documentId: Id<"doc">, versionId: Id<"dv">): Promise<ApprovalTarget | null>
  approveInTx(
    scope: WorkspaceScope,
    params: {
      readonly documentId: Id<"doc">
      readonly versionId: Id<"dv">
      readonly inboxItemId: Id<"up"> | null
      readonly budgetMicros: number
      readonly approvedBy: Id<"usr">
      readonly approvedAt: string
    },
  ): Promise<ApprovalResult>
}

export interface AutoApprovalDecision {
  readonly status: "auto_approved" | "needs_approval" | "exceeds_ceiling"
  readonly shouldStartExtraction: boolean
  readonly budgetMicros: number | null
}

export function evaluateAutoApproval(params: {
  readonly costMicrosHigh: number
  readonly autoApproveMicros: number
  readonly maxMicrosPerDocument: number
  readonly autoStart?: boolean
}): AutoApprovalDecision {
  if (params.costMicrosHigh > params.maxMicrosPerDocument) {
    return { status: "exceeds_ceiling", shouldStartExtraction: false, budgetMicros: null }
  }
  if (params.autoStart !== false && params.costMicrosHigh <= params.autoApproveMicros) {
    return { status: "auto_approved", shouldStartExtraction: true, budgetMicros: computeBudgetMicros(params.costMicrosHigh) }
  }
  return { status: "needs_approval", shouldStartExtraction: false, budgetMicros: null }
}

export async function approveDocumentVersion(
  deps: { readonly store: ApprovalStore; readonly clock: Clock; readonly maxMicrosPerDocument: number },
  input: { readonly scope: WorkspaceScope; readonly userId: Id<"usr">; readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> },
): Promise<{
  readonly documentId: Id<"doc">
  readonly versionId: Id<"dv">
  readonly jobId: Id<"job">
  readonly budgetMicros: number
  readonly state: "queued"
}> {
  const target = await deps.store.getTarget(input.scope.workspaceId, input.documentId, input.versionId)
  if (!target) {
    throw new IngestError({ status: 404, code: "not_found", title: "Document version not found", detail: "The specified document version does not exist" })
  }
  const awaitingApproval =
    target.versionState === "received" && (target.inboxState === null || target.inboxState === "needs_approval")
  const alreadyQueued =
    target.versionState === "queued" && (target.inboxState === null || target.inboxState === "queued")
  if (!awaitingApproval && !alreadyQueued) {
    throw new IngestError({
      status: 409,
      code: "conflict",
      title: "Document version is not awaiting approval",
      detail: "Only versions awaiting approval can be started",
    })
  }
  if (target.costMicrosHigh > deps.maxMicrosPerDocument) {
    throw new IngestError({
      status: 422,
      code: "approval_ceiling_exceeded",
      title: "Estimate exceeds maximum approvable spend",
      detail: "Estimated cost exceeds CS_INGEST_MAX_USD_PER_DOCUMENT and cannot be approved",
    })
  }
  const budgetMicros = computeBudgetMicros(target.costMicrosHigh)
  const approvedAt = deps.clock.now().toISOString()
  const res = await deps.store.approveInTx(input.scope, {
    documentId: target.documentId,
    versionId: target.versionId,
    inboxItemId: target.inboxItemId,
    budgetMicros,
    approvedBy: input.userId,
    approvedAt,
  })
  return { documentId: target.documentId, versionId: target.versionId, jobId: res.jobId, budgetMicros: res.budgetMicros, state: res.state }
}
