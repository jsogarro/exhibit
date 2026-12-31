import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import {
  LeaseLostError,
  type LeaseHandle,
  type LeaseStore,
} from "../../application/ports/lease"
import type { CatalogWriter } from "../catalog-sqlite/writer"

export interface SqliteLeaseStoreOptions {
  readonly writer: CatalogWriter
  readonly clock: Clock
  readonly onLeaseEvent?: (event: {
    readonly action: "acquire" | "renew" | "release"
    readonly name: string
    readonly ownerId: string
    readonly epoch: number
  }) => void
}

export interface SqliteLeaseStore extends LeaseStore {
  assertActiveInTx(db: Database.Database, lease: LeaseHandle, nowIso?: string): void
}

interface RawLeaseRow {
  readonly name: string
  readonly owner_id: string
  readonly epoch: number
  readonly expires_at: string
}

function extractWorkspaceId(leaseName: string): string | null {
  const parts = leaseName.split(":")
  return parts.length >= 2 && parts[1].startsWith("ws_") ? parts[1] : null
}

function acquireInDb(
  db: Database.Database,
  params: { readonly name: string; readonly ownerId: string; readonly ttlMs: number; readonly clock: Clock },
): LeaseHandle | null {
  const nowMs = params.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + params.ttlMs).toISOString()
  const existing = db
    .prepare("select name, owner_id, epoch, expires_at from lease where name = ?")
    .get(params.name) as RawLeaseRow | undefined

  if (!existing) {
    db.prepare(
      `insert into lease (name, workspace_id, owner_id, epoch, expires_at, heartbeat_at)
       values (?, ?, ?, 1, ?, ?)`,
    ).run(params.name, extractWorkspaceId(params.name), params.ownerId, expiresAt, nowIso)
    return { name: params.name, ownerId: params.ownerId, epoch: 1, expiresAt }
  }
  if (existing.expires_at <= nowIso) {
    const nextEpoch = existing.epoch + 1
    db.prepare(
      "update lease set owner_id = ?, epoch = ?, expires_at = ?, heartbeat_at = ? where name = ?",
    ).run(params.ownerId, nextEpoch, expiresAt, nowIso, params.name)
    return { name: params.name, ownerId: params.ownerId, epoch: nextEpoch, expiresAt }
  }
  return null
}

function renewInDb(
  db: Database.Database,
  params: { readonly name: string; readonly ownerId: string; readonly epoch: number; readonly ttlMs: number; readonly clock: Clock },
): boolean {
  const nowMs = params.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + params.ttlMs).toISOString()
  return (
    db
      .prepare(
        `update lease set expires_at = ?, heartbeat_at = ?
         where name = ? and owner_id = ? and epoch = ? and expires_at > ?`,
      )
      .run(expiresAt, nowIso, params.name, params.ownerId, params.epoch, nowIso).changes > 0
  )
}

function releaseInDb(
  db: Database.Database,
  params: { readonly name: string; readonly ownerId: string; readonly epoch: number; readonly clock: Clock },
): boolean {
  const nowIso = params.clock.now().toISOString()
  return (
    db
      .prepare(
        `update lease
         set owner_id = '', epoch = epoch + 1, expires_at = '1970-01-01T00:00:00.000Z', heartbeat_at = ?
         where name = ? and owner_id = ? and epoch = ?`,
      )
      .run(nowIso, params.name, params.ownerId, params.epoch).changes > 0
  )
}

function assertActive(db: Database.Database, lease: LeaseHandle, nowIso: string): void {
  const row = db
    .prepare("select name, owner_id, epoch, expires_at from lease where name = ?")
    .get(lease.name) as RawLeaseRow | undefined
  if (row?.epoch !== lease.epoch || row.owner_id !== lease.ownerId || row.expires_at <= nowIso) {
    throw new LeaseLostError(lease.name, lease.epoch)
  }
}

export function createSqliteLeaseStore(options: SqliteLeaseStoreOptions): SqliteLeaseStore {
  const { writer, clock, onLeaseEvent } = options
  return {
    async acquire(name, ownerId, ttlMs) {
      const handle = await writer.write((db) => acquireInDb(db, { name, ownerId, ttlMs, clock }))
      if (handle) onLeaseEvent?.({ action: "acquire", name, ownerId, epoch: handle.epoch })
      return handle
    },
    async renew(...args: Parameters<LeaseStore["renew"]>) {
      const [name, ownerId, epoch, ttlMs] = args
      const ok = await writer.write((db) => renewInDb(db, { name, ownerId, epoch, ttlMs, clock }))
      if (ok) onLeaseEvent?.({ action: "renew", name, ownerId, epoch })
      return ok
    },
    async release(name, ownerId, epoch) {
      const ok = await writer.write((db) => releaseInDb(db, { name, ownerId, epoch, clock }))
      if (ok) onLeaseEvent?.({ action: "release", name, ownerId, epoch })
    },
    assertActiveInTx: (db, lease, nowIsoOverride) => {
      assertActive(db, lease, nowIsoOverride ?? clock.now().toISOString())
    },
  }
}
