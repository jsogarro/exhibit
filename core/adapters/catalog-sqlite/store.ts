import type Database from "better-sqlite3"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type {
  CatalogStore,
  CatalogTx,
  FirstStartResult,
  WorkspaceScope,
} from "../../application/ports/catalog"
import { buildCatalogReader } from "./reader"
import { buildCatalogRetention } from "./retention"
import { buildCatalogTx } from "./tx"
import { type CatalogRole, CatalogWriter } from "./writer"

export interface SqliteCatalogStoreOptions {
  readonly dbPath: string
  readonly clock: Clock
  readonly idGen: IdGen
  readonly role?: CatalogRole
  readonly busyTimeoutMs?: number
}

export interface SqliteCatalogStore extends CatalogStore {
  readonly writer: CatalogWriter
  createWorkspace(params: {
    readonly slug: string
    readonly name: string
    readonly ownerId: Id<"usr">
  }): Promise<Id<"ws">>
}

function bootstrapLocalInTx(
  db: Database.Database,
  params: {
    readonly createIds: () => { readonly userId: Id<"usr">; readonly workspaceId: Id<"ws"> }
    readonly nowIso: string
  },
): FirstStartResult {
  // Re-check inside BEGIN IMMEDIATE so concurrent starts converge on one user and workspace (F10)
  const existingUser = db
    .prepare("select id from app_user where deleted_at is null limit 1")
    .get() as { readonly id: Id<"usr"> } | undefined
  const existingWs = db
    .prepare("select id from workspace where deleted_at is null limit 1")
    .get() as { readonly id: Id<"ws"> } | undefined

  if (existingUser && existingWs) {
    return { userId: existingUser.id, workspaceId: existingWs.id, created: false }
  }

  const ids = params.createIds()
  const userId = existingUser ? existingUser.id : ids.userId
  const workspaceId = existingWs ? existingWs.id : ids.workspaceId

  if (!existingUser) {
    db.prepare(
      "insert into app_user (id, display_name, created_at) values (?, 'Local Owner', ?)",
    ).run(userId, params.nowIso)
  }
  if (!existingWs) {
    db.prepare(
      "insert into workspace (id, slug, name, created_at) values (?, 'default', 'Default', ?)",
    ).run(workspaceId, params.nowIso)
  }

  db.prepare(
    `insert or ignore into membership (workspace_id, user_id, role, created_at)
     values (?, ?, 'owner', ?)`,
  ).run(workspaceId, userId, params.nowIso)
  db.prepare(
    `insert or ignore into corpus_stats (workspace_id, documents, charts, tables, updated_at)
     values (?, 0, 0, 0, ?)`,
  ).run(workspaceId, params.nowIso)
  db.prepare(
    "insert or ignore into audit_prune_mark (workspace_id, before_seq) values (?, 0)",
  ).run(workspaceId)

  return { userId, workspaceId, created: true }
}

function createWorkspaceInTx(
  db: Database.Database,
  options: SqliteCatalogStoreOptions,
  params: { readonly slug: string; readonly name: string; readonly ownerId: Id<"usr"> },
): Id<"ws"> {
  const wsId = options.idGen.next("ws")
  const nowIso = options.clock.now().toISOString()
  db.prepare("insert into workspace (id, slug, name, created_at) values (?, ?, ?, ?)").run(
    wsId,
    params.slug,
    params.name,
    nowIso,
  )
  db.prepare(
    "insert into membership (workspace_id, user_id, role, created_at) values (?, ?, 'owner', ?)",
  ).run(wsId, params.ownerId, nowIso)
  db.prepare(
    "insert into corpus_stats (workspace_id, documents, charts, tables, updated_at) values (?, 0, 0, 0, ?)",
  ).run(wsId, nowIso)
  db.prepare("insert into audit_prune_mark (workspace_id, before_seq) values (?, 0)").run(wsId)
  return wsId
}

export function createSqliteCatalogStore(options: SqliteCatalogStoreOptions): SqliteCatalogStore {
  const writer = new CatalogWriter({
    dbPath: options.dbPath,
    role: options.role,
    busyTimeoutMs: options.busyTimeoutMs,
  })

  const read = buildCatalogReader(() => {
    let captured!: Database.Database
    writer.readOnly((db) => {
      captured = db
    })
    return captured
  })
  const retention = buildCatalogRetention(writer)

  return {
    writer,
    read,
    retention,
    unitOfWork: <T>(scope: WorkspaceScope, fn: (tx: CatalogTx) => Promise<T>): Promise<T> =>
      writer.unitOfWork((db) =>
        fn(buildCatalogTx({ db, unitScope: scope, clock: options.clock, idGen: options.idGen })),
      ),
    ensureLocalBootstrap: (params) => {
      const existing = writer.readOnly((db) => {
        const u = db
          .prepare("select id from app_user where deleted_at is null limit 1")
          .get() as { readonly id: Id<"usr"> } | undefined
        const w = db
          .prepare("select id from workspace where deleted_at is null limit 1")
          .get() as { readonly id: Id<"ws"> } | undefined
        return u && w ? { userId: u.id, workspaceId: w.id, created: false as const } : null
      })
      if (existing) return Promise.resolve(existing)
      return writer.write((db) => bootstrapLocalInTx(db, params))
    },
    createWorkspace: (params) => writer.write((db) => createWorkspaceInTx(db, options, params)),
    health: () =>
      Promise.resolve(
        writer.readOnly((db) => {
          const schemaVersion = Number(db.pragma("user_version", { simple: true }))
          const row = db.prepare("select corpus_id from corpus where singleton = 1").get() as
            | { readonly corpus_id: string }
            | undefined
          return { ok: Boolean(row), schemaVersion, corpusId: row?.corpus_id ?? "" }
        }),
      ),
    close: () => {
      writer.close()
    },
  }
}
