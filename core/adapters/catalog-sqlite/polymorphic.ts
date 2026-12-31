import type Database from "better-sqlite3"

import type { PolymorphicParentRef, WorkspaceScope } from "../../application/ports/catalog"

export function handlePolymorphicParentDeleted(
  db: Database.Database,
  scope: WorkspaceScope,
  ref: PolymorphicParentRef,
): void {
  const ws = scope.workspaceId

  // 1. export.subject_id -> mark state = 'source_deleted'
  db.prepare(
    `update export set state = 'source_deleted'
     where workspace_id = ? and subject_type = ? and subject_id = ?`,
  ).run(ws, ref.entityType, ref.entityId)

  // 2. comment.target_id -> keep user body, clear anchor_json (per §6.5)
  db.prepare(
    `update comment set anchor_json = null
     where workspace_id = ? and target_type = ? and target_id = ?`,
  ).run(ws, ref.entityType, ref.entityId)

  // 3. schedule.subject_id -> delete schedules targeting the deleted subject
  db.prepare(
    `delete from schedule
     where workspace_id = ? and kind = ? and subject_id = ?`,
  ).run(ws, ref.entityType, ref.entityId)

  // 4. dashboard_tile.binding_id -> mark tile binding inaccessible in overrides_json
  const tiles = db
    .prepare(
      `select dashboard_version_id, tile_id, overrides_json from dashboard_tile
       where workspace_id = ? and binding_type = ? and binding_id = ?`,
    )
    .all(ws, ref.entityType, ref.entityId) as {
    readonly dashboard_version_id: string
    readonly tile_id: string
    readonly overrides_json: string
  }[]

  const updateTile = db.prepare(
    `update dashboard_tile set overrides_json = ?
     where workspace_id = ? and dashboard_version_id = ? and tile_id = ?`,
  )
  for (const tile of tiles) {
    const parsed = JSON.parse(tile.overrides_json) as Record<string, unknown>
    parsed.bindingState = "inaccessible"
    updateTile.run(JSON.stringify(parsed), ws, tile.dashboard_version_id, tile.tile_id)
  }

  // 5. usage_limit.scope_id -> delete usage limits scoped to deleted user/workspace/api_key
  if (ref.entityType === "user" || ref.entityType === "workspace") {
    db.prepare(
      `delete from usage_limit
       where workspace_id = ? and scope = ? and scope_id = ?`,
    ).run(ws, ref.entityType, ref.entityId)
  }
}
