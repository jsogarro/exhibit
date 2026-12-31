import type { CanonicalManifest } from "../../domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../domain/canonical/page.schema"
import { readCanonicalPage } from "../../domain/canonical/read"
import { validateCanonicalPage } from "../../domain/canonical/validate"
import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { deriveDisplayState, type DisplayState } from "../../domain/publish/display-state"
import {
  evaluatePublishRule,
  parseWorkspacePublishRule,
  type PageCoverageInput,
  type PublishBlocker,
  type PublishForceOption,
} from "../../domain/publish/rule"
import { assertVersionTransition } from "../../domain/publish/state-machine"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import { LeaseHeldError, type LeaseHandle, type LeaseStore } from "../ports/lease"
import type { PublishHookRegistry } from "./hooks"
import {
  buildPublishedOutcome,
  docLeaseKey,
  executeRollbackVersion,
  runAfterCommitHooks,
  runBeforeFlipHooks,
  runInTransactionHooks,
  type PublishedOutcome,
} from "./rollback"
import {
  finalizeVersionStaging,
  stageCanonicalPage,
  type FinalizeStagingResult,
  type StagePageResult,
} from "./staging"
import { readBlobJson, type PublishSnapshot, type PublishStore, type PublishTx } from "./store"

export interface PublishVersionInput {
  readonly documentVersionId: Id<"dv">
  readonly ownerId: string
  readonly leaseTtlMs?: number
  readonly force?: PublishForceOption | null
}

export type PublishVersionResult =
  | {
      readonly status: "published"
      readonly documentId: Id<"doc">
      readonly documentVersionId: Id<"dv">
      readonly previousVersionId: Id<"dv"> | null
      readonly publishSeq: number
      readonly warnings: readonly string[]
      readonly forced: boolean
      readonly displayState: DisplayState
    }
  | {
      readonly status: "blocked"
      readonly documentId: Id<"doc">
      readonly documentVersionId: Id<"dv">
      readonly blockers: readonly PublishBlocker[]
      readonly warnings: readonly string[]
      readonly displayState: DisplayState
    }

export interface RollbackVersionInput {
  readonly targetVersionId: Id<"dv">
  readonly ownerId: string
  readonly reason: string
  readonly leaseTtlMs?: number
}

export interface PublishService {
  stagePage(scope: WorkspaceScope, blobsLease: LeaseHandle, page: CanonicalPage): Promise<StagePageResult>
  finalizeStaging(scope: WorkspaceScope, blobsLease: LeaseHandle, manifest: CanonicalManifest): Promise<FinalizeStagingResult>
  publishVersion(scope: WorkspaceScope, input: PublishVersionInput): Promise<PublishVersionResult>
  rollbackVersion(scope: WorkspaceScope, input: RollbackVersionInput): Promise<PublishedOutcome>
  getDisplayState(scope: WorkspaceScope, documentVersionId: Id<"dv">): Promise<DisplayState | null>
}

export interface PublishServiceDeps {
  readonly store: PublishStore
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly hooks: PublishHookRegistry
  readonly clock: Clock
  readonly idGen: IdGen
  readonly defaultLeaseTtlMs?: number
}

interface PageBlobValidation {
  readonly valid: boolean
  readonly errors: readonly string[]
}

async function validatePageBlobsOutsideTx(
  blobs: BlobStore,
  scope: WorkspaceScope,
  snapshot: PublishSnapshot,
): Promise<ReadonlyMap<string, PageBlobValidation>> {
  const results = new Map<string, PageBlobValidation>()
  for (const page of snapshot.pages) {
    if (!page.blobSha256 || results.has(page.blobSha256)) continue
    try {
      const raw = await readBlobJson(blobs, scope, page.blobSha256)
      readCanonicalPage(raw)
      const check = validateCanonicalPage(raw)
      results.set(
        page.blobSha256,
        check.ok
          ? { valid: true, errors: [] }
          : { valid: false, errors: check.errors.map((e) => `${e.path}: ${e.message}`) },
      )
    } catch (err) {
      results.set(page.blobSha256, {
        valid: false,
        errors: [err instanceof Error ? err.message : String(err)],
      })
    }
  }
  return results
}

function buildPageCoverageInputs(
  snapshot: PublishSnapshot,
  blobChecks: ReadonlyMap<string, PageBlobValidation>,
): PageCoverageInput[] {
  return snapshot.pages.map((page) => {
    if (!page.blobSha256) return { pageNo: page.pageNo, status: page.status, schemaValid: true, schemaErrors: [] }
    const check = blobChecks.get(page.blobSha256)
    if (!check) return { pageNo: page.pageNo, status: page.status, schemaValid: false, schemaErrors: ["page blob was not validated"] }
    return { pageNo: page.pageNo, status: page.status, schemaValid: check.valid, schemaErrors: check.errors }
  })
}

async function commitPublishFlip(params: {
  readonly deps: PublishServiceDeps
  readonly scope: WorkspaceScope
  readonly tx: PublishTx
  readonly snap: PublishSnapshot
  readonly input: PublishVersionInput
  readonly warnings: readonly string[]
  readonly forced: boolean
}): Promise<PublishedOutcome> {
  const { deps, scope, tx, snap, input, warnings, forced } = params
  const flipped = await tx.flipPublishedVersion({
    documentId: snap.documentId,
    newVersionId: input.documentVersionId,
    previousVersionId: snap.previousVersionId,
    warningsJson: JSON.stringify(warnings),
    publishedAt: deps.clock.now().toISOString(),
  })
  await runInTransactionHooks({
    hooks: deps.hooks, scope, snapshot: snap, documentVersionId: input.documentVersionId,
    publishSeq: flipped.publishSeq, retiredItemIds: flipped.retiredItemIds, tx,
  })
  await tx.audit.append({
    action: "document_version.publish",
    targetType: "document_version",
    targetId: input.documentVersionId,
    outcome: "ok",
    detailsJson: JSON.stringify({
      documentId: snap.documentId, documentVersionId: input.documentVersionId,
      previousVersionId: snap.previousVersionId, publishSeq: flipped.publishSeq, forced,
      ...(forced && input.force ? { reason: input.force.reason.trim() } : {}),
    }),
  })
  return buildPublishedOutcome({ snap, documentVersionId: input.documentVersionId, publishSeq: flipped.publishSeq, warnings, forced })
}

async function runPublishUnitOfWork(params: {
  readonly deps: PublishServiceDeps
  readonly scope: WorkspaceScope
  readonly input: PublishVersionInput
  readonly leaseName: string
  readonly leaseEpoch: number
  readonly blobChecks: ReadonlyMap<string, PageBlobValidation>
}): Promise<PublishVersionResult> {
  const { deps, scope, input, leaseName, leaseEpoch, blobChecks } = params
  return deps.store.unitOfWork<PublishVersionResult>(scope, async (tx) => {
    await tx.checkLeaseEpoch(leaseName, leaseEpoch)
    const snap = await tx.loadPublishSnapshot(input.documentVersionId)
    if (!snap) throw new Error(`document_version ${input.documentVersionId} not found`)
    assertVersionTransition(snap.version.state, "published")

    const rule = parseWorkspacePublishRule(snap.workspaceSettingsJson)
    const verdict = evaluatePublishRule(rule, {
      isFirstPublish: snap.previousVersionId === null,
      pages: buildPageCoverageInputs(snap, blobChecks),
      previousPages: snap.previousPages,
      newItemCount: snap.stagedItems.length,
      previousItemCount: snap.previousVersionId ? snap.previousLiveItems.length : null,
      force: input.force,
    })

    if (!verdict.ok) {
      assertVersionTransition(snap.version.state, "staged")
      await tx.recordPublishBlockers(input.documentVersionId, JSON.stringify(verdict.blockers), JSON.stringify(verdict.warnings))
      return {
        status: "blocked",
        documentId: snap.documentId,
        documentVersionId: input.documentVersionId,
        blockers: verdict.blockers,
        warnings: verdict.warnings,
        displayState: deriveDisplayState({ versionState: "staged", pageStatuses: snap.pages.map((p) => p.status), hasBlockers: true }),
      }
    }
    return commitPublishFlip({ deps, scope, tx, snap, input, warnings: verdict.warnings, forced: verdict.forced })
  })
}

async function executePublishVersion(
  deps: PublishServiceDeps,
  scope: WorkspaceScope,
  input: PublishVersionInput,
): Promise<PublishVersionResult> {
  const preSnap = await deps.store.readPublishSnapshot(scope, input.documentVersionId)
  if (!preSnap) throw new Error(`document_version ${input.documentVersionId} not found`)
  const leaseName = docLeaseKey(scope.workspaceId, preSnap.documentId)
  const lease = await deps.leases.acquire(leaseName, input.ownerId, input.leaseTtlMs ?? deps.defaultLeaseTtlMs ?? 60_000)
  if (!lease) throw new LeaseHeldError(leaseName)

  let committed: PublishedOutcome | null = null
  try {
    const blobChecks = await validatePageBlobsOutsideTx(deps.blobs, scope, preSnap)
    await runBeforeFlipHooks({ hooks: deps.hooks, scope, snapshot: preSnap, documentVersionId: input.documentVersionId, lease })
    const outcome = await runPublishUnitOfWork({ deps, scope, input, leaseName, leaseEpoch: lease.epoch, blobChecks })
    if (outcome.status === "published") committed = outcome
    return outcome
  } finally {
    await deps.leases.release(leaseName, input.ownerId, lease.epoch)
    if (committed) await runAfterCommitHooks(deps.hooks, scope, committed)
  }
}

export function createPublishService(deps: PublishServiceDeps): PublishService {
  const stagingDeps = { store: deps.store, blobs: deps.blobs, clock: deps.clock, idGen: deps.idGen }
  return {
    stagePage: (scope, blobsLease, rawPage) => stageCanonicalPage({ deps: stagingDeps, scope, blobsLease, rawPage }),
    finalizeStaging: (scope, blobsLease, rawManifest) => finalizeVersionStaging({ deps: stagingDeps, scope, blobsLease, rawManifest }),
    publishVersion: (scope, input) => executePublishVersion(deps, scope, input),
    rollbackVersion: (scope, input) => executeRollbackVersion(deps, scope, input),
    async getDisplayState(scope, documentVersionId) {
      const snap = await deps.store.readPublishSnapshot(scope, documentVersionId)
      if (!snap) return null
      return deriveDisplayState({
        versionState: snap.version.state,
        pageStatuses: snap.pages.map((p) => p.status),
        hasBlockers: snap.version.publishBlockersJson !== null,
        indexState: snap.indexState,
      })
    },
  }
}
