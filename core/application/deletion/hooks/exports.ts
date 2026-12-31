import type { PurgeDomainHook } from "./index"
import { inPlaceholders } from "../purge-catalog-helpers"

/**
 * Purge hook for the export domain (AC-36@M6, D149):
 * marks every citing export row (by document, item, or item_version) as source_deleted
 * with asset_id nulled, and removes any orphaned export asset rows.
 */
export function createExportsPurgeHook(): PurgeDomainHook {
  return {
    name: "exports",
    run(ctx) {
      const { db, workspaceId, documentId, itemIds, itemVersionIds } = ctx
      const assetIdsToRemove = new Set<string>()

      const collectAndMark = (sqlWhere: string, params: readonly unknown[]): void => {
        const rows = db
          .prepare(`select id, asset_id from export where workspace_id = ? and (${sqlWhere})`)
          .all(workspaceId, ...params) as { readonly id: string; readonly asset_id: string | null }[]
        if (rows.length === 0) return
        for (const r of rows) {
          if (r.asset_id) assetIdsToRemove.add(r.asset_id)
        }
        db.prepare(
          `update export set state = 'source_deleted', asset_id = null
           where workspace_id = ? and (${sqlWhere})`,
        ).run(workspaceId, ...params)
      }

      collectAndMark("subject_type = 'document' and subject_id = ?", [documentId])
      if (itemIds.length > 0) {
        collectAndMark(`subject_type = 'item' and subject_id in (${inPlaceholders(itemIds)})`, itemIds)
      }
      if (itemVersionIds.length > 0) {
        collectAndMark(
          `subject_type = 'item_version' and subject_id in (${inPlaceholders(itemVersionIds)})`,
          itemVersionIds,
        )
      }

      if (assetIdsToRemove.size > 0) {
        const ids = Array.from(assetIdsToRemove)
        db.prepare(
          `delete from asset where workspace_id = ? and kind = 'export' and id in (${inPlaceholders(ids)})`,
        ).run(workspaceId, ...ids)
      }
    },
  }
}
