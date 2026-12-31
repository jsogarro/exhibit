import type { PurgeDomainHook } from "./index"

export function createDashboardsPurgeHook(): PurgeDomainHook {
  return { name: "dashboards", run({ db, workspaceId, itemIds }) {
    const clear = db.prepare(`update dashboard_tile set binding_id=null,pinned_item_version_id=null,overrides_json='{"inaccessible":true}'
      where workspace_id=? and binding_type='item' and binding_id=?`)
    for (const id of itemIds) clear.run(workspaceId,id)
  } }
}
