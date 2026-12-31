import type { SqlDbLike } from "./types"

export const MAINTENANCE_LEASE_NAME = "catalog-maintenance"

export interface MaintenanceState {
  readonly active: boolean
  readonly ownerId: string | null
  readonly expiresAt: string | null
}

interface RawMaintenanceRow {
  readonly owner_id: string
  readonly expires_at: string
}

export function getMaintenanceState(db: SqlDbLike, nowIso: string): MaintenanceState {
  const row = db
    .prepare("select owner_id, expires_at from lease where name = ?")
    .get(MAINTENANCE_LEASE_NAME) as RawMaintenanceRow | undefined
  if (!row || row.owner_id.length === 0 || row.expires_at <= nowIso) {
    return { active: false, ownerId: null, expiresAt: null }
  }
  return { active: true, ownerId: row.owner_id, expiresAt: row.expires_at }
}

export function isMaintenanceActiveInDb(db: SqlDbLike, nowIso: string): boolean {
  return getMaintenanceState(db, nowIso).active
}

export function acquireMaintenanceFlagInDb(params: {
  readonly db: SqlDbLike
  readonly ownerId: string
  readonly nowMs: number
  readonly maxSeconds: number
}): { readonly acquired: boolean; readonly expiresAt: string } {
  const nowIso = new Date(params.nowMs).toISOString()
  const expiresAt = new Date(params.nowMs + params.maxSeconds * 1000).toISOString()
  const existing = params.db
    .prepare("select owner_id, epoch, expires_at from lease where name = ?")
    .get(MAINTENANCE_LEASE_NAME) as
    | { readonly owner_id: string; readonly epoch: number; readonly expires_at: string }
    | undefined

  if (!existing) {
    params.db
      .prepare(
        `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
         values (?, null, ?, 1, ?, ?)`,
      )
      .run(MAINTENANCE_LEASE_NAME, params.ownerId, expiresAt, nowIso)
    return { acquired: true, expiresAt }
  }
  if (existing.expires_at <= nowIso || existing.owner_id.length === 0 || existing.owner_id === params.ownerId) {
    params.db
      .prepare(
        "update lease set owner_id = ?, epoch = epoch + 1, expires_at = ?, heartbeat_at = ? where name = ?",
      )
      .run(params.ownerId, expiresAt, nowIso, MAINTENANCE_LEASE_NAME)
    return { acquired: true, expiresAt }
  }
  return { acquired: false, expiresAt: existing.expires_at }
}

export function releaseMaintenanceFlagInDb(db: SqlDbLike, ownerId: string, nowIso: string): boolean {
  return (
    db
      .prepare(
        `update lease
         set owner_id = '', epoch = epoch + 1, expires_at = '1970-01-01T00:00:00.000Z', heartbeat_at = ?
         where name = ? and owner_id = ?`,
      )
      .run(nowIso, MAINTENANCE_LEASE_NAME, ownerId).changes > 0
  )
}
