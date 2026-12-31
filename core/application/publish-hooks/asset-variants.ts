import type { Clock } from "../../domain/clock"
import type { PublishHookRegistry } from "../publish/hooks"

const ASSET_VARIANTS_DELAY_MS = 1_000

/**
 * Enqueues the worker-only asset.variants job inside the publish transaction (spec §6.5, AC-144).
 * Uses a short post-publish delay so variant generation runs after the ingest pipeline settles.
 */
export function registerAssetVariantsPublishHook(
  hooks: PublishHookRegistry,
  deps?: { readonly clock?: Clock },
): void {
  hooks.registerInTransaction({
    name: "asset-variants-in-tx",
    async run(ctx) {
      const runAfter = deps?.clock
        ? new Date(deps.clock.now().getTime() + ASSET_VARIANTS_DELAY_MS).toISOString()
        : undefined
      await ctx.tx.jobs.enqueue({
        type: "asset.variants",
        priority: 0,
        ...(runAfter ? { runAfter } : {}),
        idempotencyKey: `asset.variants:${ctx.documentVersionId}:${String(ctx.publishSeq)}`,
        payloadJson: JSON.stringify({
          documentId: ctx.documentId,
          documentVersionId: ctx.documentVersionId,
        }),
      })
    },
  })
}
