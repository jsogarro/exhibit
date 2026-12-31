import BetterSqlite3 from "better-sqlite3"

import { configureSqliteConnection, isSqliteBusyError } from "../sqlite-pragmas"
import { isInsideTxn, runInsideTxnMarker } from "../txn-guard"

export class CatalogBusyError extends Error {
  readonly code = "busy"
  constructor(timeoutMs: number) {
    super(`Catalog database busy after ${String(timeoutMs)} ms`)
    this.name = "CatalogBusyError"
  }
}

export class NestedUnitOfWorkError extends Error {
  readonly code = "nested_unit_of_work"
  constructor() {
    super("Nested catalog unitOfWork or writer call inside an active transaction is forbidden")
    this.name = "NestedUnitOfWorkError"
  }
}

export type CatalogRole = "web" | "worker"

export interface CatalogWriterOptions {
  readonly dbPath: string
  readonly role?: CatalogRole
  readonly busyTimeoutMs?: number
}

interface MutexWaiter {
  readonly resolve: () => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  settled: boolean
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function openMigrationConnection(dbPath: string, busyTimeoutMs = 5_000): BetterSqlite3.Database {
  const db = new BetterSqlite3(dbPath)
  try {
    configureSqliteConnection(db, {
      wal: true,
      synchronous: "FULL",
      foreignKeys: true,
      trustedSchema: false,
      busyTimeoutMs,
    })
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

export class CatalogWriter {
  private readonly writeDb: BetterSqlite3.Database
  private readonly readDb: BetterSqlite3.Database
  private readonly role: CatalogRole
  private readonly busyTimeoutMs: number
  private locked = false
  private readonly waiters: MutexWaiter[] = []

  constructor(options: CatalogWriterOptions) {
    this.role = options.role ?? "web"
    this.busyTimeoutMs = options.busyTimeoutMs ?? 5_000
    const runtimeBusyTimeoutMs = this.role === "web" ? 25 : this.busyTimeoutMs

    this.writeDb = new BetterSqlite3(options.dbPath)
    try {
      configureSqliteConnection(this.writeDb, {
        wal: true,
        synchronous: "FULL",
        foreignKeys: true,
        trustedSchema: false,
        busyTimeoutMs: runtimeBusyTimeoutMs,
        openBusyTimeoutMs: this.busyTimeoutMs,
      })
      this.readDb = new BetterSqlite3(options.dbPath, { readonly: true, fileMustExist: true })
    } catch (err) {
      this.writeDb.close()
      throw err
    }
    try {
      configureSqliteConnection(this.readDb, {
        synchronous: "FULL",
        foreignKeys: true,
        trustedSchema: false,
        busyTimeoutMs: runtimeBusyTimeoutMs,
      })
    } catch (err) {
      this.readDb.close()
      this.writeDb.close()
      throw err
    }
  }

  private acquireMutex(deadlineMs: number): Promise<void> {
    if (!this.locked) {
      this.locked = true
      return Promise.resolve()
    }
    const remaining = Math.max(0, deadlineMs - Date.now())
    if (remaining === 0) {
      return Promise.reject(new CatalogBusyError(this.busyTimeoutMs))
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: MutexWaiter = {
        resolve,
        reject,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) {
            return
          }
          waiter.settled = true
          const idx = this.waiters.indexOf(waiter)
          if (idx !== -1) {
            this.waiters.splice(idx, 1)
          }
          reject(new CatalogBusyError(this.busyTimeoutMs))
        }, remaining),
      }
      this.waiters.push(waiter)
    })
  }

  private releaseMutex(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next && !next.settled) {
        next.settled = true
        clearTimeout(next.timer)
        next.resolve()
        return
      }
    }
    this.locked = false
  }

  private async beginImmediate(deadlineMs: number): Promise<void> {
    let begun = false
    while (!begun) {
      try {
        this.writeDb.exec("BEGIN IMMEDIATE")
        begun = true
      } catch (err) {
        if (!isSqliteBusyError(err)) {
          throw err
        }
        const remaining = deadlineMs - Date.now()
        if (remaining <= 0) {
          throw new CatalogBusyError(this.busyTimeoutMs)
        }
        const jitter = 10 + Math.floor(Math.random() * 15)
        await sleepMs(Math.min(remaining, jitter))
      }
    }
  }

  async unitOfWork<T>(fn: (db: BetterSqlite3.Database) => Promise<T>): Promise<T> {
    if (isInsideTxn()) {
      throw new NestedUnitOfWorkError()
    }
    const deadlineMs = Date.now() + this.busyTimeoutMs
    await this.acquireMutex(deadlineMs)
    try {
      await this.beginImmediate(deadlineMs)
      try {
        const result = await runInsideTxnMarker(() => fn(this.writeDb))
        this.writeDb.exec("COMMIT")
        return result
      } catch (err) {
        if (this.writeDb.inTransaction) {
          this.writeDb.exec("ROLLBACK")
        }
        throw err
      }
    } finally {
      this.releaseMutex()
    }
  }

  async write<T>(fn: (db: BetterSqlite3.Database) => T | Promise<T>): Promise<T> {
    if (isInsideTxn()) {
      throw new NestedUnitOfWorkError()
    }
    const deadlineMs = Date.now() + this.busyTimeoutMs
    await this.acquireMutex(deadlineMs)
    try {
      await this.beginImmediate(deadlineMs)
      try {
        const result = await fn(this.writeDb)
        this.writeDb.exec("COMMIT")
        return result
      } catch (err) {
        if (this.writeDb.inTransaction) {
          this.writeDb.exec("ROLLBACK")
        }
        throw err
      }
    } finally {
      this.releaseMutex()
    }
  }

  readOnly<T>(fn: (db: BetterSqlite3.Database) => T): T {
    return fn(this.readDb)
  }

  close(): void {
    this.readDb.close()
    this.writeDb.close()
  }
}
