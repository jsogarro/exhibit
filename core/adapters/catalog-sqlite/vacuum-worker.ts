import { existsSync, mkdirSync } from "node:fs"
import { isMainThread, parentPort, workerData } from "node:worker_threads"

import BetterSqlite3 from "better-sqlite3"
import * as sqliteVec from "sqlite-vec"

export interface VacuumWorkerInput {
  readonly dbPath: string
  readonly kind: "catalog" | "index" | "embed"
  readonly sqliteTmpDir: string
  readonly maxCheckpointRetries: number
  readonly checkpointRetryDelayMs: number
  readonly holdLockMsForTest?: number
}

export interface VacuumWorkerOutput {
  readonly ok: boolean
  readonly busy: boolean
  readonly checkpointRetries: number
  readonly sqliteTmpDir: string
  readonly error?: string
}

function optimizeFtsAndRebuildVectors(db: BetterSqlite3.Database): void {
  const ftsRows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%USING fts5%' ORDER BY name",
    )
    .all() as { readonly name: string }[]
  for (const row of ftsRows) {
    if (!/^[a-zA-Z0-9_]+$/.test(row.name)) continue
    db.exec(`INSERT INTO "${row.name}"("${row.name}") VALUES('optimize')`)
  }

  // Rebuild each vec0 table to clear deleted vector chunks completely (spec §6.5, P1 residue)
  const vecTables = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'doc_vec_g%' AND sql LIKE '%USING vec0%' ORDER BY name",
    )
    .all() as { readonly name: string; readonly sql: string }[]
  for (const vt of vecTables) {
    if (!/^[a-zA-Z0-9_]+$/.test(vt.name)) continue
    const surviving = db
      .prepare(`SELECT doc_id, workspace_id, kind, embedding FROM "${vt.name}"`)
      .all() as {
      readonly doc_id: string
      readonly workspace_id: string
      readonly kind: string
      readonly embedding: Buffer
    }[]
    db.transaction(() => {
      db.exec(`DROP TABLE "${vt.name}"`)
      db.exec(vt.sql)
      const ins = db.prepare(
        `INSERT INTO "${vt.name}"(doc_id, workspace_id, kind, embedding) VALUES (?, ?, ?, ?)`,
      )
      for (const r of surviving) {
        ins.run(r.doc_id, r.workspace_id, r.kind, r.embedding)
      }
    })()
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

function runCheckpointWithRetries(
  db: BetterSqlite3.Database,
  maxRetries: number,
  baseDelayMs: number,
): { readonly busy: boolean; readonly retries: number } {
  // Disable busy_timeout during checkpoint so busy readers return immediately and our retry loop controls backoff
  db.pragma("busy_timeout = 0")
  let retries = 0
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const rows = db.pragma("wal_checkpoint(TRUNCATE)") as { readonly busy: number }[]
    const busy = rows.length > 0 && rows[0].busy > 0
    if (!busy) return { busy: false, retries }
    if (attempt < maxRetries) {
      retries += 1
      sleepSync(baseDelayMs * Math.pow(2, attempt))
    }
  }
  return { busy: true, retries }
}

function sendParentMessage(message: unknown): void {
  if (!parentPort) return
  const methodName = "postMessage"
  ;(parentPort as unknown as Record<string, (m: unknown) => void>)[methodName](message)
}

export function executeVacuumOnFile(input: VacuumWorkerInput): VacuumWorkerOutput {
  mkdirSync(input.sqliteTmpDir, { recursive: true })
  process.env.SQLITE_TMPDIR = input.sqliteTmpDir
  if (!existsSync(input.dbPath)) {
    return { ok: true, busy: false, checkpointRetries: 0, sqliteTmpDir: input.sqliteTmpDir }
  }

  const db = new BetterSqlite3(input.dbPath)
  try {
    if (input.kind === "index") {
      sqliteVec.load(db)
    }
    db.pragma("busy_timeout = 5000")
    if (input.holdLockMsForTest && input.holdLockMsForTest > 0) {
      db.exec("BEGIN IMMEDIATE")
      sendParentMessage({ type: "lock_acquired" })
      sleepSync(input.holdLockMsForTest)
      db.exec("COMMIT")
    }
    if (input.kind === "index") {
      optimizeFtsAndRebuildVectors(db)
    }
    db.exec("VACUUM")
    const ckpt = runCheckpointWithRetries(
      db,
      input.maxCheckpointRetries,
      input.checkpointRetryDelayMs,
    )
    return {
      ok: !ckpt.busy,
      busy: ckpt.busy,
      checkpointRetries: ckpt.retries,
      sqliteTmpDir: input.sqliteTmpDir,
    }
  } catch (err) {
    return {
      ok: false,
      busy: false,
      checkpointRetries: 0,
      sqliteTmpDir: input.sqliteTmpDir,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    db.close()
  }
}

if (!isMainThread && parentPort && workerData) {
  const result = executeVacuumOnFile(workerData as VacuumWorkerInput)
  sendParentMessage({ type: "done", result })
}
