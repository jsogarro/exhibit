import type { Id } from "../../domain/ids"
import type { IndexService } from "../index/types"
import type { WorkspaceScope } from "../ports/catalog"
import type { JobQueue, JobState } from "../ports/jobs"

export interface RefreshLiveRetrySearchIndexParams {
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly jobId: Id<"job">
  readonly refreshGeneration: string
  readonly indexService: IndexService
  readonly jobs: JobQueue
  readonly vectorStoreEnabled: boolean
  readonly findExistingVectorJobState?: (
    workspaceId: Id<"ws">,
    idempotencyKey: string,
  ) => JobState | null | Promise<JobState | null>
  readonly restoreVectorReady?: (workspaceId: Id<"ws">, documentVersionId: Id<"dv">) => Promise<void>
}

export interface RefreshLiveRetrySearchIndexResult {
  readonly idempotencyKey: string
  readonly created: boolean
  readonly jobState: JobState | null
}

export function liveRetryVectorIdempotencyKey(
  documentVersionId: Id<"dv">,
  jobId: Id<"job">,
  refreshGeneration: string,
): string {
  return `index.vectors:${documentVersionId}:retry:${jobId}:${refreshGeneration}`
}

export async function refreshLiveRetrySearchIndex(
  params: RefreshLiveRetrySearchIndexParams,
): Promise<RefreshLiveRetrySearchIndexResult> {
  const {
    scope,
    documentId,
    documentVersionId,
    jobId,
    refreshGeneration,
    indexService,
    jobs,
    vectorStoreEnabled,
    findExistingVectorJobState,
    restoreVectorReady,
  } = params
  const idempotencyKey = liveRetryVectorIdempotencyKey(documentVersionId, jobId, refreshGeneration)
  if (!vectorStoreEnabled) {
    await indexService.indexKeywordForVersion(scope, documentVersionId)
    return { idempotencyKey, created: false, jobState: null }
  }

  const existingState = (await findExistingVectorJobState?.(scope.workspaceId, idempotencyKey)) ?? null
  if (existingState !== null) {
    // Same-generation vector job already exists (queued, leased, succeeded, or terminal):
    // refresh keyword docs without resetting vector_state back to pending or enqueuing a duplicate.
    await indexService.indexKeywordForVersion(scope, documentVersionId, { vectorPending: false })
    return { idempotencyKey, created: false, jobState: existingState }
  }

  await indexService.indexKeywordForVersion(scope, documentVersionId, { vectorPending: true })
  const enqueued = await jobs.enqueue(scope, {
    type: "index.vectors",
    priority: 15,
    idempotencyKey,
    payloadJson: JSON.stringify({ documentId, documentVersionId }),
    progressJson: JSON.stringify({ documentId, versionId: documentVersionId }),
  })
  // Guard against a concurrent caller completing the same-generation job between lookup and enqueue.
  if (!enqueued.created && enqueued.job.state === "succeeded") {
    await restoreVectorReady?.(scope.workspaceId, documentVersionId)
  }
  return { idempotencyKey, created: enqueued.created, jobState: enqueued.job.state }
}
