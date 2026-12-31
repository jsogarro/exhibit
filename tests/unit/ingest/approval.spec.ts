import { describe, expect, it } from "vitest"

import {
  approveDocumentVersion,
  evaluateAutoApproval,
  type ApprovalStore,
  type ApprovalTarget,
} from "../../../core/application/ingest/approval"
import { computeBudgetMicros } from "../../../core/domain/ingest/estimate"
import type { Id } from "../../../core/domain/ids"

const WS = "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ws">
const USR = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"usr">
const DOC = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"doc">
const DV = "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"dv">
const UP = "up_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"up">
const JOB = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"job">

function makeFakeApprovalStore(target: ApprovalTarget | null) {
  const audits: { action: string; targetId: string | null; detailsJson: string }[] = []
  const enqueued: { type: string; budgetMicros: number }[] = []
  let approvedRecord: { budgetMicros: number; approvedBy: Id<"usr">; approvedAt: string } | null = null

  const store: ApprovalStore = {
    getTarget: () => Promise.resolve(target),
    approveInTx: (_scope, params) => {
      approvedRecord = {
        budgetMicros: params.budgetMicros,
        approvedBy: params.approvedBy,
        approvedAt: params.approvedAt,
      }
      audits.push({
        action: "document_version.approve",
        targetId: params.versionId,
        detailsJson: JSON.stringify({ documentId: params.documentId, documentVersionId: params.versionId }),
      })
      enqueued.push({ type: "ingest.extract_version", budgetMicros: params.budgetMicros })
      return Promise.resolve({ jobId: JOB, budgetMicros: params.budgetMicros, state: "queued" })
    },
  }

  return { store, audits, enqueued, getApproved: () => approvedRecord }
}

describe("ingest/approval", () => {
  it("AC-29: an estimate above the auto-approve limit leaves the item needs_approval and runs no extraction until approved", () => {
    const decision = evaluateAutoApproval({
      costMicrosHigh: 3_000_000, // $3.00
      autoApproveMicros: 2_000_000, // $2.00
      maxMicrosPerDocument: 20_000_000, // $20.00
    })
    expect(decision.status).toBe("needs_approval")
    expect(decision.shouldStartExtraction).toBe(false)
    expect(decision.budgetMicros).toBeNull()
  })

  it("AC-29: approval is audited and sets budget_micros to 1.25 × the approved high estimate; at or below the limit it is auto-approved with the same rule; above the ceiling it cannot be approved", async () => {
    // At limit ($2.00) -> auto-approved with 1.25 * $2.00 = $2.50 = 2_500_000 micros
    const autoAtLimit = evaluateAutoApproval({
      costMicrosHigh: 2_000_000,
      autoApproveMicros: 2_000_000,
      maxMicrosPerDocument: 20_000_000,
    })
    expect(autoAtLimit.status).toBe("auto_approved")
    expect(autoAtLimit.shouldStartExtraction).toBe(true)
    expect(autoAtLimit.budgetMicros).toBe(2_500_000)
    expect(computeBudgetMicros(2_000_000)).toBe(2_500_000)

    // Above auto-approve ($5.00), below ceiling ($20.00) -> manual approval succeeds, audited, budget = 1.25 * 5M = 6_250_000
    const fake = makeFakeApprovalStore({
      documentId: DOC,
      versionId: DV,
      inboxItemId: UP,
      inboxState: "needs_approval",
      versionState: "received",
      costMicrosHigh: 5_000_000,
      costMicrosLow: 1_000_000,
    })
    const res = await approveDocumentVersion(
      {
        store: fake.store,
        clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
        maxMicrosPerDocument: 20_000_000,
      },
      {
        scope: { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-1" },
        userId: USR,
        documentId: DOC,
        versionId: DV,
      },
    )
    expect(res.budgetMicros).toBe(6_250_000)
    expect(Number.isInteger(res.budgetMicros)).toBe(true)
    expect(fake.audits).toHaveLength(1)
    expect(fake.audits[0].action).toBe("document_version.approve")
    expect(fake.enqueued).toEqual([{ type: "ingest.extract_version", budgetMicros: 6_250_000 }])

    // Above ceiling ($25.00 > $20.00) -> cannot be approved
    const overCeiling = makeFakeApprovalStore({
      documentId: DOC,
      versionId: DV,
      inboxItemId: UP,
      inboxState: "needs_approval",
      versionState: "received",
      costMicrosHigh: 25_000_000,
      costMicrosLow: 4_000_000,
    })
    await expect(
      approveDocumentVersion(
        {
          store: overCeiling.store,
          clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
          maxMicrosPerDocument: 20_000_000,
        },
        {
          scope: { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-2" },
          userId: USR,
          documentId: DOC,
          versionId: DV,
        },
      ),
    ).rejects.toMatchObject({ code: "approval_ceiling_exceeded" })
    expect(overCeiling.audits).toHaveLength(0)
    expect(overCeiling.enqueued).toHaveLength(0)

    // Non-received or already-started/published versions cannot be approved (409 conflict, zero jobs enqueued)
    for (const blocked of [
      { inboxState: "canceled" as const, versionState: "rejected" },
      { inboxState: "needs_approval" as const, versionState: "rejected" },
      { inboxState: "canceled" as const, versionState: "received" },
      { inboxState: "ready" as const, versionState: "published" },
      { inboxState: "ingesting" as const, versionState: "extracting" },
      { inboxState: "needs_approval" as const, versionState: "staged" },
      { inboxState: "failed" as const, versionState: "failed" },
      { inboxState: "ready" as const, versionState: "superseded" },
    ]) {
      const rejectedTarget = makeFakeApprovalStore({
        documentId: DOC,
        versionId: DV,
        inboxItemId: UP,
        inboxState: blocked.inboxState,
        versionState: blocked.versionState,
        costMicrosHigh: 5_000_000,
        costMicrosLow: 1_000_000,
      })
      await expect(
        approveDocumentVersion(
          {
            store: rejectedTarget.store,
            clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
            maxMicrosPerDocument: 20_000_000,
          },
          {
            scope: { workspaceId: WS, actor: { kind: "user", userId: USR }, requestId: "req-3" },
            userId: USR,
            documentId: DOC,
            versionId: DV,
          },
        ),
      ).rejects.toMatchObject({ status: 409, code: "conflict" })
      expect(rejectedTarget.audits).toHaveLength(0)
      expect(rejectedTarget.enqueued).toHaveLength(0)
    }
  })
})
