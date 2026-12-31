import type { Id } from "../../domain/ids"
import type { AuditEventInput, WorkspaceScope } from "../ports/catalog"
import type { JobRow, NewJob } from "../ports/jobs"
import type { LeaseHandle } from "../ports/lease"

export interface PublishHookItemSummary {
  readonly itemId: Id<"itm">
  readonly itemVersionId: Id<"itv">
  readonly kind: "chart" | "table"
  readonly pageNo: number
  readonly ordinal: number
  readonly title: string
}

export interface BeforeFlipHookContext {
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly previousVersionId: Id<"dv"> | null
  readonly lease: LeaseHandle
  readonly stagedItems: readonly PublishHookItemSummary[]
}

export interface PublishHookTx {
  readonly jobs: {
    enqueue(job: NewJob): Promise<{ readonly job: JobRow; readonly created: boolean }>
  }
  readonly audit: {
    append(event: AuditEventInput): Promise<void>
  }
}

export interface InTransactionHookContext {
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly previousVersionId: Id<"dv"> | null
  readonly publishSeq: number
  readonly retiredItemIds: readonly Id<"itm">[]
  readonly tx: PublishHookTx
}

export interface AfterCommitHookContext {
  readonly scope: WorkspaceScope
  readonly documentId: Id<"doc">
  readonly documentVersionId: Id<"dv">
  readonly previousVersionId: Id<"dv"> | null
  readonly publishSeq: number
  readonly warnings: readonly string[]
}

export interface BeforeFlipHook {
  readonly name: string
  run(ctx: BeforeFlipHookContext): Promise<void> | void
}

export interface InTransactionHook {
  readonly name: string
  run(ctx: InTransactionHookContext): Promise<void> | void
}

export interface AfterCommitHook {
  readonly name: string
  run(ctx: AfterCommitHookContext): Promise<void> | void
}

export interface PublishHookRegistry {
  readonly beforeFlip: readonly BeforeFlipHook[]
  readonly inTransaction: readonly InTransactionHook[]
  readonly afterCommit: readonly AfterCommitHook[]
  registerBeforeFlip(hook: BeforeFlipHook): void
  registerInTransaction(hook: InTransactionHook): void
  registerAfterCommit(hook: AfterCommitHook): void
}

export function createPublishHookRegistry(): PublishHookRegistry {
  const beforeFlip: BeforeFlipHook[] = []
  const inTransaction: InTransactionHook[] = []
  const afterCommit: AfterCommitHook[] = []

  return {
    beforeFlip,
    inTransaction,
    afterCommit,
    registerBeforeFlip(hook) {
      beforeFlip.push(hook)
    },
    registerInTransaction(hook) {
      inTransaction.push(hook)
    },
    registerAfterCommit(hook) {
      afterCommit.push(hook)
    },
  }
}
