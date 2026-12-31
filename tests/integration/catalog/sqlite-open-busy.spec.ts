import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { CatalogWriter, openMigrationConnection } from "../../../core/adapters/catalog-sqlite/writer"
import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"

const HERE_FILE = fileURLToPath(import.meta.url)

const LOCK_HOLDER_WORKER_CODE = `
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");

const req = createRequire(workerData.requireFrom);
const BetterSqlite3 = req("better-sqlite3");
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

const db = new BetterSqlite3(workerData.dbPath);
try {
  db.exec("BEGIN IMMEDIATE");
  parentPort.postMessage({ type: "locked" });
  Atomics.wait(sleepBuf, 0, 0, workerData.holdMs);
  const releasedAt = Date.now();
  db.exec("COMMIT");
  parentPort.postMessage({ type: "released", releasedAt });
} finally {
  if (db.inTransaction) db.exec("ROLLBACK");
  db.close();
}
`

async function withHeldReservedLock<T>(
  dbPath: string,
  holdMs: number,
  fn: () => T | Promise<T>,
): Promise<{ readonly value: T; readonly finishedAt: number; readonly releasedAt: number }> {
  const worker = new Worker(LOCK_HOLDER_WORKER_CODE, {
    eval: true,
    workerData: { dbPath, holdMs, requireFrom: HERE_FILE },
  })
  let releasedAt = 0
  const locked = new Promise<void>((resolve, reject) => {
    const onMessage = (msg: { readonly type?: string; readonly releasedAt?: number }) => {
      if (msg.type === "locked") {
        worker.off("error", onError)
        resolve()
      } else if (msg.type === "released" && typeof msg.releasedAt === "number") {
        releasedAt = msg.releasedAt
      }
    }
    const onError = (err: Error) => {
      worker.off("message", onMessage)
      reject(err)
    }
    worker.on("message", onMessage)
    worker.once("error", onError)
  })
  const done = new Promise<void>((resolve, reject) => {
    worker.once("exit", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`lock-holder worker exited ${String(code)}`))
    })
  })

  try {
    await locked
    const value = await fn()
    const finishedAt = Date.now()
    await done
    return { value, finishedAt, releasedAt }
  } catch (err) {
    await done
    throw err
  }
}

describe("concurrent SQLite WAL open under lock contention", () => {
  it("createSqliteSearchIndex switches to WAL without SQLITE_BUSY when another connection holds a RESERVED lock", async () => {
    // Warm up sqlite-vec native extension so openIndexDatabase reaches applyIndexPragmas while the lock is held.
    const warmup = createSqliteSearchIndex({
      dbPath: ":memory:",
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "fp-v1",
      useWorkerThread: false,
    })
    await warmup.close()

    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-idx-"))
    const dbPath = path.join(dir, "index.db")
    try {
      const { value: idx, finishedAt, releasedAt } = await withHeldReservedLock(dbPath, 150, () =>
        createSqliteSearchIndex({
          dbPath,
          corpusId: "cor_01J00000000000000000000001",
          generation: 1,
          dims: 4,
          modelFingerprint: "fp-v1",
          role: "worker",
          busyTimeoutMs: 2_000,
          useWorkerThread: false,
        }),
      )
      try {
        expect(finishedAt).toBeGreaterThanOrEqual(releasedAt)
        expect(idx.inspectPragmas()).toEqual({
          journalMode: "wal",
          busyTimeout: 2_000,
          trustedSchema: 0,
        })
        await idx.ensure()
      } finally {
        await idx.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("openMigrationConnection switches to WAL without SQLITE_BUSY under a held RESERVED lock", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-mig-"))
    const dbPath = path.join(dir, "catalog.db")
    try {
      const { value: db, finishedAt, releasedAt } = await withHeldReservedLock(dbPath, 150, () =>
        openMigrationConnection(dbPath, 2_000),
      )
      try {
        expect(finishedAt).toBeGreaterThanOrEqual(releasedAt)
        expect(String(db.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal")
        expect(Number(db.pragma("busy_timeout", { simple: true }))).toBe(2_000)
        expect(Number(db.pragma("synchronous", { simple: true }))).toBe(2)
        expect(Number(db.pragma("foreign_keys", { simple: true }))).toBe(1)
        expect(Number(db.pragma("trusted_schema", { simple: true }))).toBe(0)
      } finally {
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("CatalogWriter switches to WAL under a held RESERVED lock for both worker and web roles while preserving runtime busy_timeout", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-writer-"))
    try {
      const workerDbPath = path.join(dir, "worker-catalog.db")
      const { value: workerWriter, finishedAt: workerFinished, releasedAt: workerReleased } =
        await withHeldReservedLock(workerDbPath, 150, () =>
          new CatalogWriter({ dbPath: workerDbPath, role: "worker", busyTimeoutMs: 2_000 }),
        )
      try {
        expect(workerFinished).toBeGreaterThanOrEqual(workerReleased)
        const pragmas = await workerWriter.write((db) => ({
          journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
          busyTimeout: Number(db.pragma("busy_timeout", { simple: true })),
        }))
        expect(pragmas).toEqual({ journalMode: "wal", busyTimeout: 2_000 })
      } finally {
        workerWriter.close()
      }

      const webDbPath = path.join(dir, "web-catalog.db")
      const { value: webWriter, finishedAt: webFinished, releasedAt: webReleased } =
        await withHeldReservedLock(webDbPath, 150, () =>
          new CatalogWriter({ dbPath: webDbPath, role: "web", busyTimeoutMs: 2_000 }),
        )
      try {
        expect(webFinished).toBeGreaterThanOrEqual(webReleased)
        const pragmas = await webWriter.write((db) => ({
          journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
          busyTimeout: Number(db.pragma("busy_timeout", { simple: true })),
        }))
        expect(pragmas).toEqual({ journalMode: "wal", busyTimeout: 25 })
      } finally {
        webWriter.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("rebaselineCatalog switches to WAL without SQLITE_BUSY under a held RESERVED lock", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-rebaseline-"))
    const dbPath = path.join(dir, "catalog.db")
    try {
      const seed = new BetterSqlite3(dbPath)
      seed.exec(`
        create table schema_migrations (
          version text primary key,
          name text not null,
          checksum text not null,
          applied_at text not null,
          app_version text not null
        );
      `)
      seed.pragma("journal_mode = DELETE")
      seed.close()

      const catalogFiles = createSqliteCatalogFiles()
      const { finishedAt, releasedAt } = await withHeldReservedLock(dbPath, 150, () =>
        catalogFiles.rebaseline({
          rootDir: dir,
          sql: "",
          checksum: "sha256-test",
          appliedAt: "2026-12-26T00:00:00.000Z",
          appVersion: "0.1.0",
        }),
      )
      expect(finishedAt).toBeGreaterThanOrEqual(releasedAt)

      const verify = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
      try {
        expect(String(verify.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal")
        const row = verify.prepare("select version, checksum from schema_migrations").get() as {
          readonly version: string
          readonly checksum: string
        }
        expect(row).toEqual({ version: "0001", checksum: "sha256-test" })
      } finally {
        verify.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("createSqliteEmbedCache switches to WAL under a held RESERVED lock for worker and web roles", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-embed-"))
    try {
      const workerDbPath = path.join(dir, "worker-embed.db")
      const { value: workerCache, finishedAt: workerFinished, releasedAt: workerReleased } =
        await withHeldReservedLock(workerDbPath, 150, () =>
          createSqliteEmbedCache({ dbPath: workerDbPath, role: "worker", busyTimeoutMs: 2_000 }),
        )
      try {
        expect(workerFinished).toBeGreaterThanOrEqual(workerReleased)
        expect(workerCache.inspectPragmas()).toEqual({
          journalMode: "wal",
          busyTimeout: 2_000,
          trustedSchema: 0,
        })
      } finally {
        workerCache.close()
      }

      const webDbPath = path.join(dir, "web-embed.db")
      const { value: webCache, finishedAt: webFinished, releasedAt: webReleased } =
        await withHeldReservedLock(webDbPath, 300, () =>
          createSqliteEmbedCache({ dbPath: webDbPath, role: "web", busyTimeoutMs: 2_000 }),
        )
      try {
        expect(webFinished).toBeGreaterThanOrEqual(webReleased)
        expect(webCache.inspectPragmas()).toEqual({
          journalMode: "wal",
          busyTimeout: 250,
          trustedSchema: 0,
        })
        const ok = await webCache.put({
          workspaceId: "ws_01J00000000000000000000001",
          model: "openai/text-embedding-3-small",
          dims: 2,
          inputSha256: "b".repeat(64),
          vector: new Float32Array([1, 0]),
        })
        expect(ok).toBe(true)
      } finally {
        webCache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("retries up to busyTimeoutMs and throws SQLITE_BUSY when a RESERVED lock is never released", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-wal-timeout-"))
    const dbPath = path.join(dir, "stuck.db")
    const blocker = new BetterSqlite3(dbPath)
    try {
      blocker.exec("BEGIN IMMEDIATE")
      const started = Date.now()
      let thrown: unknown = null
      try {
        createSqliteSearchIndex({
          dbPath,
          corpusId: "cor_01J00000000000000000000001",
          generation: 1,
          dims: 4,
          modelFingerprint: "fp-v1",
          role: "worker",
          busyTimeoutMs: 120,
          useWorkerThread: false,
        })
      } catch (err) {
        thrown = err
      }
      const elapsed = Date.now() - started
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as { readonly code?: string }).code).toBe("SQLITE_BUSY")
      expect(elapsed).toBeGreaterThanOrEqual(90)
      expect(elapsed).toBeLessThan(1_500)
    } finally {
      if (blocker.inTransaction) blocker.exec("ROLLBACK")
      blocker.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
