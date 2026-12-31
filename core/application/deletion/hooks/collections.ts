import type { PurgeDomainHook } from "./index"
import { inPlaceholders } from "../purge-catalog-helpers"

export function collectionPurgeHook(): PurgeDomainHook {
  return {
    name: "collections",
    run({ db, workspaceId, documentId, itemIds }) {
      const assets = db.prepare(`update export set state='source_deleted',source_documents_json='[]'
        where workspace_id=? and exists(select 1 from json_each(source_documents_json) where value=?)
        returning id,asset_id`).all(workspaceId, documentId) as { id: string; asset_id: string | null }[]
      for (const row of assets) {
        db.prepare("update export set asset_id=null where workspace_id=? and id=?").run(workspaceId, row.id)
        db.prepare("delete from asset where workspace_id=? and id=?").run(workspaceId, row.asset_id)
      }
      if (!itemIds.length) return
      const ids = inPlaceholders(itemIds)
      db.prepare(`update comment set anchor_json=null, item_version_id=null
        where workspace_id=? and target_type='item' and target_id in (${ids})`).run(workspaceId, ...itemIds)
    },
  }
}
