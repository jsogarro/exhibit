import type { Id } from "../../domain/ids"
import type { SqlWriterLike } from "../deletion/types"

/**
 * Expires export rows older than cutoffIso in one transaction per workspace:
 * sets export.state = 'expired', nulls export.asset_id, and deletes the now-unreferenced
 * export asset rows so blobs.gc deletes the export blob files (AC-128@M6, D134).
 */
export async function expireOldExports(writer: SqlWriterLike, cutoffIso: string): Promise<number> {
  const workspaces = writer.readOnly(
    (db) => db.prepare("select id from workspace").all() as { readonly id: Id<"ws"> }[],
  )
  let totalExpired = 0
  for (const { id: workspaceId } of workspaces) {
    totalExpired += await writer.write((db) => {
      const due = db
        .prepare(
          `select id, asset_id from export
           where workspace_id = ? and state = 'ready' and created_at < ?`,
        )
        .all(workspaceId, cutoffIso) as {
        readonly id: Id<"exp">
        readonly asset_id: Id<"ast"> | null
      }[]
      if (due.length === 0) return 0

      db.prepare(
        `update export set state = 'expired', asset_id = null
         where workspace_id = ? and state = 'ready' and created_at < ?`,
      ).run(workspaceId, cutoffIso)

      const delAsset = db.prepare(
        "delete from asset where workspace_id = ? and id = ? and kind = 'export'",
      )
      for (const row of due) {
        if (row.asset_id) {
          delAsset.run(workspaceId, row.asset_id)
        }
      }
      return due.length
    })
  }
  return totalExpired
}
