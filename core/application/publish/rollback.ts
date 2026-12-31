import type { Id } from "../../domain/ids"
import { deriveDisplayState } from "../../domain/publish/display-state"
import { PublishForceReasonRequiredError } from "../../domain/publish/rule"
import { assertVersionTransition } from "../../domain/publish/state-machine"
import type { WorkspaceScope } from "../ports/catalog"
import { LeaseHeldError, type LeaseHandle } from "../ports/lease"
import type { PublishHookRegistry } from "./hooks"
import type { PublishServiceDeps, PublishVersionResult, RollbackVersionInput } from "./service"
import type { PublishSnapshot, PublishTx } from "./store"

export type PublishedOutcome = Extract<PublishVersionResult, { readonly status: "published" }>

export function docLeaseKey(workspaceId: Id<"ws">, documentId: Id<"doc">): string {
  return `doc:${workspaceId}:${documentId}`
}

export function buildPublishedOutcome(params: {
  readonly snap: PublishSnapshot
  readonly documentVersionId: Id<"dv">
  readonly publishSeq: number
  readonly warnings: readonly string[]
  readonly forced: boolean
}): PublishedOutcome {
  const { snap, documentVersionId, publishSeq, warnings, forced } = params
  return {
    status: "published",
    documentId: snap.documentId,
    documentVersionId,
    previousVersionId: snap.previousVersionId,
    publishSeq,
    warnings,
    forced,
    displayState: deriveDisplayState({
      versionState: "published",
      pageStatuses: snap.pages.map((p) => p.status),
      hasBlockers: false,
      indexState: snap.indexState,
    }),
  }
}

export async function runBeforeFlipHooks(params: {
  readonly hooks: PublishHookRegistry
  readonly scope: WorkspaceScope
  readonly snapshot: PublishSnapshot
  readonly documentVersionId: Id<"dv">
  readonly lease: LeaseHandle
}): Promise<void> {
  for (const hook of params.hooks.beforeFlip) {
    await hook.run({
      scope: params.scope,
      documentId: params.snapshot.documentId,
      documentVersionId: params.documentVersionId,
      previousVersionId: params.snapshot.previousVersionId,
      lease: params.lease,
      stagedItems: params.snapshot.stagedItems,
    })
  }
}

export async function runInTransactionHooks(params: {
  readonly hooks: PublishHookRegistry
  readonly scope: WorkspaceScope
  readonly snapshot: PublishSnapshot
  readonly documentVersionId: Id<"dv">
  readonly publishSeq: number
  readonly retiredItemIds: readonly Id<"itm">[]
  readonly tx: PublishTx
}): Promise<void> {
  for (const hook of params.hooks.inTransaction) {
    await hook.run({
      scope: params.scope,
      documentId: params.snapshot.documentId,
      documentVersionId: params.documentVersionId,
      previousVersionId: params.snapshot.previousVersionId,
      publishSeq: params.publishSeq,
      retiredItemIds: params.retiredItemIds,
      tx: { jobs: params.tx.jobs, audit: params.tx.audit },
    })
  }
}

export async function runAfterCommitHooks(
  hooks: PublishHookRegistry,
  scope: WorkspaceScope,
  committed: PublishedOutcome,
): Promise<void> {
  for (const hook of hooks.afterCommit) {
    await hook.run({
      scope,
      documentId: committed.documentId,
      documentVersionId: committed.documentVersionId,
      previousVersionId: committed.previousVersionId,
      publishSeq: committed.publishSeq,
      warnings: committed.warnings,
    })
  }
}

async function applyRollbackFlipInTx(params: {
  readonly deps: PublishServiceDeps
  readonly scope: WorkspaceScope
  readonly tx: PublishTx
  readonly snap: PublishSnapshot
  readonly targetVersionId: Id<"dv">
  readonly reason: string
}): Promise<PublishedOutcome> {
  const { deps, scope, tx, snap, targetVersionId, reason } = params
  const publishedAt = deps.clock.now().toISOString()
  const flipped = await tx.flipPublishedVersion({
    documentId: snap.documentId,
    newVersionId: targetVersionId,
    previousVersionId: snap.previousVersionId,
    warningsJson: "[]",
    publishedAt,
    isRollback: true,
  })
  await runInTransactionHooks({
    hooks: deps.hooks,
    scope,
    snapshot: snap,
    documentVersionId: targetVersionId,
    publishSeq: flipped.publishSeq,
    retiredItemIds: flipped.retiredItemIds,
    tx,
  })
  await tx.audit.append({
    action: "document_version.rollback",
    targetType: "document_version",
    targetId: targetVersionId,
    outcome: "ok",
    detailsJson: JSON.stringify({
      documentId: snap.documentId,
      documentVersionId: targetVersionId,
      previousVersionId: snap.previousVersionId,
      publishSeq: flipped.publishSeq,
      reason,
    }),
  })
  return buildPublishedOutcome({ snap, documentVersionId: targetVersionId, publishSeq: flipped.publishSeq, warnings: [], forced: false })
}

export async function executeRollbackVersion(
  deps: PublishServiceDeps,
  scope: WorkspaceScope,
  input: RollbackVersionInput,
): Promise<PublishedOutcome> {
  const reason = input.reason.trim()
  if (reason.length === 0) throw new PublishForceReasonRequiredError()

  const preSnap = await deps.store.readPublishSnapshot(scope, input.targetVersionId)
  if (!preSnap) throw new Error(`document_version ${input.targetVersionId} not found`)

  const leaseName = docLeaseKey(scope.workspaceId, preSnap.documentId)
  const lease = await deps.leases.acquire(leaseName, input.ownerId, input.leaseTtlMs ?? deps.defaultLeaseTtlMs ?? 60_000)
  if (!lease) throw new LeaseHeldError(leaseName)

  let committed: PublishedOutcome | null = null
  try {
    await runBeforeFlipHooks({ hooks: deps.hooks, scope, snapshot: preSnap, documentVersionId: input.targetVersionId, lease })
    committed = await deps.store.unitOfWork<PublishedOutcome>(scope, async (tx) => {
      await tx.checkLeaseEpoch(leaseName, lease.epoch)
      const snap = await tx.loadPublishSnapshot(input.targetVersionId)
      if (!snap) throw new Error(`document_version ${input.targetVersionId} not found`)
      assertVersionTransition(snap.version.state, "published")
      return applyRollbackFlipInTx({ deps, scope, tx, snap, targetVersionId: input.targetVersionId, reason })
    })
    return committed
  } finally {
    await deps.leases.release(leaseName, input.ownerId, lease.epoch)
    if (committed) await runAfterCommitHooks(deps.hooks, scope, committed)
  }
}
