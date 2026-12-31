import { mkdirSync } from "node:fs"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"

import type {
  EmbedCache,
  EmbedCacheKey,
  EmbedCacheOwnerInput,
  EmbedCachePutInput,
} from "../../application/ports/embed-cache"
import type { Id } from "../../domain/ids"
import { configureSqliteConnection, isSqliteBusyError } from "../sqlite-pragmas"

export type EmbedCacheWriteStage = "after_cache_write" | "after_owner_write"

export interface CreateSqliteEmbedCacheOptions {
  readonly dbPath: string
  readonly role?: "web" | "worker"
  readonly busyTimeoutMs?: number
  readonly onStatementForTest?: (stage: EmbedCacheWriteStage) => void
}

export interface SqliteEmbedCache extends EmbedCache {
  inspectPragmas(): { readonly journalMode: string; readonly busyTimeout: number; readonly trustedSchema: number }
  close(): void
}

function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
}

function bufferToFloat32(buf: Buffer): Float32Array {
  const copy = new Uint8Array(buf.byteLength)
  copy.set(buf)
  return new Float32Array(copy.buffer)
}

function openEmbedCacheDb(options: CreateSqliteEmbedCacheOptions): {
  readonly db: BetterSqlite3.Database
  readonly role: "web" | "worker"
} {
  const isMemory = options.dbPath === ":memory:"
  if (!isMemory) mkdirSync(path.dirname(options.dbPath), { recursive: true })
  const role = options.role ?? "worker"
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000
  const runtimeBusyTimeoutMs = role === "web" ? Math.min(busyTimeoutMs, 250) : busyTimeoutMs
  const db = new BetterSqlite3(options.dbPath)
  try {
    configureSqliteConnection(db, {
      wal: !isMemory,
      synchronous: "NORMAL",
      trustedSchema: false,
      busyTimeoutMs,
    })
    const hasTables = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'owner_by_key'").get(),
    )
    if (!hasTables) {
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS embed_cache (
            workspace_id TEXT NOT NULL,
            model TEXT NOT NULL,
            dims INTEGER NOT NULL,
            input_sha256 TEXT NOT NULL,
            vector BLOB NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (workspace_id, model, dims, input_sha256)
          ) WITHOUT ROWID;

          CREATE TABLE IF NOT EXISTS owner (
            workspace_id TEXT NOT NULL,
            document_version_id TEXT NOT NULL,
            model TEXT NOT NULL,
            dims INTEGER NOT NULL,
            input_sha256 TEXT NOT NULL,
            PRIMARY KEY (workspace_id, document_version_id, model, dims, input_sha256)
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS owner_by_key ON owner (workspace_id, model, dims, input_sha256);
        `)
      }).immediate()
    }
    if (runtimeBusyTimeoutMs !== busyTimeoutMs) {
      db.pragma(`busy_timeout = ${String(runtimeBusyTimeoutMs)}`)
    }
    return { db, role }
  } catch (err) {
    db.close()
    throw err
  }
}

function prepareEmbedCacheStmts(db: BetterSqlite3.Database) {
  return {
    getStmt: db.prepare(
      "SELECT vector FROM embed_cache WHERE workspace_id = ? AND model = ? AND dims = ? AND input_sha256 = ?",
    ),
    putStmt: db.prepare(
      `INSERT OR IGNORE INTO embed_cache (workspace_id, model, dims, input_sha256, vector, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    putOwnerStmt: db.prepare(
      `INSERT OR IGNORE INTO owner (workspace_id, document_version_id, model, dims, input_sha256)
       VALUES (?, ?, ?, ?, ?)`,
    ),
    listOwnersStmt: db.prepare(
      `SELECT workspace_id, model, dims, input_sha256 FROM owner
       WHERE workspace_id = ? AND document_version_id = ?
       ORDER BY model, dims, input_sha256`,
    ),
    deleteOwnerStmt: db.prepare(
      "DELETE FROM owner WHERE workspace_id = ? AND document_version_id = ?",
    ),
    deleteCacheStmt: db.prepare(
      "DELETE FROM embed_cache WHERE workspace_id = ? AND model = ? AND dims = ? AND input_sha256 = ?",
    ),
  }
}

function buildPutWithOwnerTx(
  db: BetterSqlite3.Database,
  stmts: ReturnType<typeof prepareEmbedCacheStmts>,
  onStatementForTest?: (stage: EmbedCacheWriteStage) => void,
) {
  const { putStmt, putOwnerStmt } = stmts
  return db.transaction(
    (input: EmbedCachePutInput & { readonly documentVersionId: Id<"dv"> }, nowIso: string) => {
      putStmt.run(input.workspaceId, input.model, input.dims, input.inputSha256, float32ToBuffer(input.vector), nowIso)
      onStatementForTest?.("after_cache_write")
      putOwnerStmt.run(
        input.workspaceId,
        input.documentVersionId,
        input.model,
        input.dims,
        input.inputSha256,
      )
      onStatementForTest?.("after_owner_write")
    },
  )
}

export function createSqliteEmbedCache(options: CreateSqliteEmbedCacheOptions): SqliteEmbedCache {
  const { db, role } = openEmbedCacheDb(options)
  const stmts = prepareEmbedCacheStmts(db)
  const putWithOwnerTx = buildPutWithOwnerTx(db, stmts, options.onStatementForTest)

  return {
    inspectPragmas: () => ({
      journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
      busyTimeout: Number(db.pragma("busy_timeout", { simple: true })),
      trustedSchema: Number(db.pragma("trusted_schema", { simple: true })),
    }),
    get(key: EmbedCacheKey): Promise<Float32Array | null> {
      const row = stmts.getStmt.get(key.workspaceId, key.model, key.dims, key.inputSha256) as { readonly vector: Buffer } | undefined
      return Promise.resolve(row ? bufferToFloat32(row.vector) : null)
    },
    put(input: EmbedCachePutInput): Promise<boolean> {
      try {
        stmts.putStmt.run(input.workspaceId, input.model, input.dims, input.inputSha256, float32ToBuffer(input.vector), new Date().toISOString())
        return Promise.resolve(true)
      } catch (err) {
        if (role === "web" && isSqliteBusyError(err)) return Promise.resolve(false)
        throw err
      }
    },
    recordOwner(input: EmbedCacheOwnerInput): Promise<void> {
      stmts.putOwnerStmt.run(input.workspaceId, input.documentVersionId, input.model, input.dims, input.inputSha256)
      return Promise.resolve()
    },
    async putWithOwner(input: EmbedCachePutInput & { readonly documentVersionId: Id<"dv"> }): Promise<void> {
      putWithOwnerTx(input, new Date().toISOString())
      await Promise.resolve()
    },
    listOwners(workspaceId: Id<"ws">, documentVersionId: Id<"dv">): Promise<readonly EmbedCacheKey[]> {
      const rows = stmts.listOwnersStmt.all(workspaceId, documentVersionId) as {
        readonly workspace_id: Id<"ws">; readonly model: string; readonly dims: number; readonly input_sha256: string
      }[]
      return Promise.resolve(rows.map((r) => ({ workspaceId: r.workspace_id, model: r.model, dims: r.dims, inputSha256: r.input_sha256 })))
    },
    deleteByDocumentVersions(workspaceId: Id<"ws">, documentVersionIds: readonly Id<"dv">[]) {
      if (documentVersionIds.length === 0) {
        return Promise.resolve({ deletedOwners: 0, deletedEntries: 0 })
      }
      const res = db.transaction(() => {
        let deletedOwners = 0
        let deletedEntries = 0
        for (const dvId of documentVersionIds) {
          const keys = stmts.listOwnersStmt.all(workspaceId, dvId) as {
            readonly model: string; readonly dims: number; readonly input_sha256: string
          }[]
          deletedOwners += stmts.deleteOwnerStmt.run(workspaceId, dvId).changes
          for (const k of keys) {
            deletedEntries += stmts.deleteCacheStmt.run(workspaceId, k.model, k.dims, k.input_sha256).changes
          }
        }
        return { deletedOwners, deletedEntries }
      })()
      return Promise.resolve(res)
    },
    close: () => { db.close() },
  }
}
