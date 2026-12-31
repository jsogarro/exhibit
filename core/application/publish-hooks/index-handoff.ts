import type { Id } from "../../domain/ids"
import type { IndexCatalogStore, IndexService } from "../index/types"
import type { PublishHookRegistry } from "../publish/hooks"

export type PublishCrashPoint = "after_index_write" | "after_pointer_flip" | "after_old_doc_delete"

export type PublishCrashHook = (point: PublishCrashPoint) => void

export class VersionNotRetainedError extends Error {
  readonly code = "version_not_retained"
  readonly documentVersionId: Id<"dv">

  constructor(documentVersionId: Id<"dv">) {
    super(
      `Cannot roll back to version ${documentVersionId}: retained page and crop blobs were pruned by retention; re-ingest the PDF instead.`,
    )
    this.name = "VersionNotRetainedError"
    this.documentVersionId = documentVersionId
  }
}

export const SUPERSEDED_RETENTION_KEEP_COUNT = 3

export interface RegisterIndexPublishHooksDeps {
  readonly indexService: IndexService
  readonly indexStore: IndexCatalogStore
  readonly vectorStoreEnabled: boolean
  readonly onPublishCrash?: PublishCrashHook
}

async function guardRollbackRetention(
  deps: RegisterIndexPublishHooksDeps,
  workspaceId: Id<"ws">,
  documentVersionId: Id<"dv">,
): Promise<void> {
  const retentionInfo = await deps.indexStore.getRollbackRetentionInfo(
    workspaceId,
    documentVersionId,
  )
  if (
    retentionInfo?.state === "superseded" &&
    retentionInfo.supersededRank > SUPERSEDED_RETENTION_KEEP_COUNT &&
    !retentionInfo.hasRetainedBlobs
  ) {
    throw new VersionNotRetainedError(documentVersionId)
  }
}

export function registerIndexPublishHooks(
  hooks: PublishHookRegistry,
  deps: RegisterIndexPublishHooksDeps,
): void {
  hooks.registerBeforeFlip({
    name: "index-handoff-before-flip",
    async run(ctx) {
      await guardRollbackRetention(deps, ctx.scope.workspaceId, ctx.documentVersionId)
      await deps.indexService.indexKeywordForVersion(ctx.scope, ctx.documentVersionId, {
        vectorPending: deps.vectorStoreEnabled,
      })
      deps.onPublishCrash?.("after_index_write")
    },
  })

  hooks.registerInTransaction({
    name: "index-handoff-in-tx",
    async run(ctx) {
      if (deps.vectorStoreEnabled) {
        await ctx.tx.jobs.enqueue({
          type: "index.vectors",
          priority: 15,
          idempotencyKey: `index.vectors:${ctx.documentVersionId}:${String(ctx.publishSeq)}`,
          payloadJson: JSON.stringify({ documentId: ctx.documentId, documentVersionId: ctx.documentVersionId }),
          progressJson: JSON.stringify({ documentId: ctx.documentId, versionId: ctx.documentVersionId }),
        })
      }
      if (ctx.previousVersionId) {
        await ctx.tx.jobs.enqueue({
          type: "index.retire",
          priority: 10,
          idempotencyKey: `index.retire:${ctx.previousVersionId}:${String(ctx.publishSeq)}`,
          payloadJson: JSON.stringify({ documentId: ctx.documentId, documentVersionId: ctx.previousVersionId }),
        })
      }
    },
  })

  hooks.registerAfterCommit({
    name: "index-handoff-after-commit",
    async run(ctx) {
      deps.onPublishCrash?.("after_pointer_flip")
      if (ctx.previousVersionId) {
        await deps.indexService.retireVersionDocs(ctx.scope, ctx.previousVersionId)
        deps.onPublishCrash?.("after_old_doc_delete")
      }
    },
  })
}
