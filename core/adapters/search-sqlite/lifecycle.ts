import { mkdirSync } from "node:fs"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

import type { Id } from "../../domain/ids"
import { dropPageSpanGenerationTables } from "./page-spans"
import { applyIndexPragmas, ensureBaseIndexSchema } from "./schema"

export function openIndexDatabase(options: {
  readonly dbPath: string
  readonly role?: "web" | "worker"
  readonly busyTimeoutMs?: number
}): {
  readonly db: BetterSqlite3.Database
  readonly isMemory: boolean
  readonly busyTimeoutMs: number
} {
  const isMemory = options.dbPath === ":memory:"
  if (!isMemory) mkdirSync(path.dirname(options.dbPath), { recursive: true })
  const role = options.role ?? "worker"
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000
  const db = new BetterSqlite3(options.dbPath)
  try {
    sqliteVec.load(db)
    applyIndexPragmas(db, {
      isMemory,
      busyTimeoutMs: role === "web" ? Math.min(busyTimeoutMs, 5_000) : busyTimeoutMs,
      openBusyTimeoutMs: busyTimeoutMs,
    })
    const hasBase = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_fts_registry'").get(),
    )
    if (!hasBase) ensureBaseIndexSchema(db)
    return { db, isMemory, busyTimeoutMs }
  } catch (err) {
    db.close()
    throw err
  }
}

export function dropGenerationTables(
  db: BetterSqlite3.Database,
  generation: number,
  vecTable: string,
): void {
  const ftsRows = db
    .prepare("SELECT table_name, view_name FROM search_fts_registry WHERE generation = ?")
    .all(generation) as { readonly table_name: string; readonly view_name: string }[]
  for (const row of ftsRows) {
    db.exec(`DROP TABLE IF EXISTS "${row.table_name}"`)
    db.exec(`DROP VIEW IF EXISTS "${row.view_name}"`)
  }
  db.exec(`DROP TABLE IF EXISTS "${vecTable}"`)
  db.prepare("DELETE FROM search_fts_registry WHERE generation = ?").run(generation)
  db.prepare("DELETE FROM search_doc WHERE generation = ?").run(generation)
  dropPageSpanGenerationTables(db, generation)
  db.prepare("DELETE FROM search_generation_meta WHERE generation = ?").run(generation)
}

export function listDocIdsPage(
  db: BetterSqlite3.Database,
  params: { readonly generation: number; readonly cursor?: string; readonly limit: number },
): { readonly ids: readonly Id<"itv">[]; readonly nextCursor: string | null } {
  const rows = (
    params.cursor
      ? db.prepare("SELECT doc_id FROM search_doc WHERE generation = ? AND doc_id > ? ORDER BY doc_id ASC LIMIT ?").all(params.generation, params.cursor, params.limit + 1)
      : db.prepare("SELECT doc_id FROM search_doc WHERE generation = ? ORDER BY doc_id ASC LIMIT ?").all(params.generation, params.limit + 1)
  ) as { readonly doc_id: Id<"itv"> }[]
  const hasMore = rows.length > params.limit
  const ids = (hasMore ? rows.slice(0, params.limit) : rows).map((r) => r.doc_id)
  return { ids, nextCursor: hasMore && ids.length > 0 ? ids[ids.length - 1] : null }
}
