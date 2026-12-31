import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"

export function withReadonlySqliteCopy<T>(dbPath: string, fn: (db: BetterSqlite3.Database) => T): T {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ro-"))
  const copyPath = path.join(tmpDir, path.basename(dbPath))
  try {
    copyFileSync(dbPath, copyPath)
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${dbPath}${suffix}`
      if (existsSync(sidecar)) copyFileSync(sidecar, `${copyPath}${suffix}`)
    }
    const db = new BetterSqlite3(copyPath, { readonly: true })
    try {
      return fn(db)
    } finally {
      db.close()
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function readCliFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  return idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}
