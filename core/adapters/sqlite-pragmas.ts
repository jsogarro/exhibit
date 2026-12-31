import type BetterSqlite3 from "better-sqlite3"

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

export interface ConfigureSqliteOptions {
  readonly wal?: boolean
  readonly synchronous?: "NORMAL" | "FULL"
  readonly foreignKeys?: boolean
  readonly trustedSchema?: boolean
  readonly busyTimeoutMs: number
  readonly openBusyTimeoutMs?: number
}

export function isSqliteBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as { readonly code?: string }).code
  if (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    code?.startsWith("SQLITE_BUSY_") ||
    code?.startsWith("SQLITE_LOCKED_")
  ) {
    return true
  }
  return /database is locked|SQLITE_BUSY/i.test(err.message)
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

// SQLite skips busy_timeout when PRAGMA journal_mode = WAL upgrades SHARED -> EXCLUSIVE under a
// competing RESERVED lock, returning SQLITE_BUSY immediately; retry with bounded backoff until WAL.
function enableWalMode(db: BetterSqlite3.Database, timeoutMs: number): void {
  const budgetMs = Math.max(0, timeoutMs)
  const deadline = Date.now() + budgetMs
  let backoffMs = 5

  for (;;) {
    const remaining = Math.max(0, deadline - Date.now())
    db.pragma(`busy_timeout = ${String(remaining)}`)
    try {
      const mode = String(db.pragma("journal_mode = WAL", { simple: true })).toLowerCase()
      if (mode === "wal") {
        return
      }
      if (Date.now() >= deadline) {
        throw new Error(`Failed to enable WAL journal mode (got "${mode}") within ${String(budgetMs)} ms`)
      }
    } catch (err) {
      if (!isSqliteBusyError(err) || Date.now() >= deadline) {
        throw err
      }
    }
    const sleepFor = Math.min(Math.max(1, deadline - Date.now()), backoffMs + Math.floor(Math.random() * 10))
    sleepSync(sleepFor)
    backoffMs = Math.min(50, backoffMs * 2)
  }
}

export function configureSqliteConnection(
  db: BetterSqlite3.Database,
  options: ConfigureSqliteOptions,
): void {
  const openTimeout = Math.max(0, options.openBusyTimeoutMs ?? options.busyTimeoutMs)
  db.pragma(`busy_timeout = ${String(openTimeout)}`)
  if (options.wal) {
    enableWalMode(db, openTimeout)
  }
  if (options.synchronous !== undefined) {
    db.pragma(`synchronous = ${options.synchronous}`)
  }
  if (options.foreignKeys !== undefined) {
    db.pragma(`foreign_keys = ${options.foreignKeys ? "ON" : "OFF"}`)
  }
  if (options.trustedSchema !== undefined) {
    db.pragma(`trusted_schema = ${options.trustedSchema ? "ON" : "OFF"}`)
  }
  db.pragma(`busy_timeout = ${String(Math.max(0, options.busyTimeoutMs))}`)
}
