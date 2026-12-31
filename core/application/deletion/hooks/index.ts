import type { Id } from "../../../domain/ids"
import type { SqlDbLike } from "../types"

export interface PurgeHookContext {
  readonly workspaceId: Id<"ws">
  readonly documentId: Id<"doc">
  readonly versionIds: readonly Id<"dv">[]
  readonly itemIds: readonly Id<"itm">[]
  readonly itemVersionIds: readonly Id<"itv">[]
  readonly nowIso: string
  readonly db: SqlDbLike
}

export interface PurgeDomainHook {
  readonly name: string
  run(ctx: PurgeHookContext): Promise<void> | void
}

export interface PurgeHookRegistry {
  readonly hooks: readonly PurgeDomainHook[]
  register(hook: PurgeDomainHook): void
  runAll(ctx: PurgeHookContext): Promise<void>
}

export function createPurgeHookRegistry(): PurgeHookRegistry {
  const hooks: PurgeDomainHook[] = []
  return {
    hooks,
    register(hook) {
      hooks.push(hook)
    },
    async runAll(ctx) {
      for (const hook of hooks) {
        await hook.run(ctx)
      }
    },
  }
}
