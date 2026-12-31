import type { SqliteCatalogStore } from "../../../../core/adapters/catalog-sqlite/store"
import type { Id } from "../../../../core/domain/ids"

export interface MutationSampleContext {
  readonly store: SqliteCatalogStore
  readonly workspaceId: Id<"ws">
  readonly userId: Id<"usr">
}

export interface MutationSample {
  readonly operationId: string
  readonly method: string
  readonly path: string
  readonly prepare: (ctx: MutationSampleContext) => Promise<{
    readonly urlPath: string
    readonly body?: unknown
  }>
}

export const mutationSamples: readonly MutationSample[] = [
  {
    operationId: "cancelJob",
    method: "POST",
    path: "/v1/jobs/{id}/cancel",
    prepare: async ({ store, workspaceId, userId }) => {
      const job = await store.unitOfWork(
        {
          workspaceId,
          actor: { kind: "user", userId },
          requestId: "seed-job-cancel",
        },
        async (tx) => {
          const enqueued = await tx.jobs.enqueue({
            type: "test.cancel.sample",
            idempotencyKey: `sample-cancel-${String(Math.random())}`,
            payloadJson: "{}",
          })
          return enqueued.job
        },
      )
      return { urlPath: `/v1/jobs/${job.id}/cancel` }
    },
  },
]
