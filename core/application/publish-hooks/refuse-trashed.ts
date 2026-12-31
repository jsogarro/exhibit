import type { Id } from "../../domain/ids"
import type { PublishHookRegistry } from "../publish/hooks"

export class DocumentTrashedError extends Error {
  readonly code = "document_trashed"
  readonly retryable = false
  readonly documentId: Id<"doc">

  constructor(documentId: Id<"doc">) {
    super(`document_trashed: cannot publish trashed document ${documentId}`)
    this.name = "DocumentTrashedError"
    this.documentId = documentId
  }
}

export interface RefuseTrashedDeps {
  readonly isDocumentTrashed: (workspaceId: Id<"ws">, documentId: Id<"doc">) => Promise<boolean> | boolean
}

/**
 * Registers the trash refusal guard FIRST in beforeFlip (before keyword index upsert)
 * and in inTransaction (inside the publish flip transaction) (D178, V5A-15).
 */
export function registerRefuseTrashedHooks(
  hooks: PublishHookRegistry,
  deps: RefuseTrashedDeps,
): void {
  hooks.registerBeforeFlip({
    name: "refuse-trashed-before-flip",
    async run(ctx) {
      if (await deps.isDocumentTrashed(ctx.scope.workspaceId, ctx.documentId)) {
        throw new DocumentTrashedError(ctx.documentId)
      }
    },
  })

  hooks.registerInTransaction({
    name: "refuse-trashed-in-tx",
    async run(ctx) {
      if (await deps.isDocumentTrashed(ctx.scope.workspaceId, ctx.documentId)) {
        throw new DocumentTrashedError(ctx.documentId)
      }
    },
  })
}
