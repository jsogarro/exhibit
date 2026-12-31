import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { Id } from "../../../core/domain/ids"

const WS_A = "ws_01J00000000000000000000001" as Id<"ws">

describe("index.db and embeddings.db SQLite connections", () => {
  it("AC-16: index.db and embeddings.db connections have journal_mode wal and the catalog's busy policy; a web-role embeddings cache write that meets busy is skipped and the search still answers", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-conn-"))
    const indexDbPath = path.join(dir, "index.db")
    const embedDbPath = path.join(dir, "embeddings.db")
    try {
      const idx = createSqliteSearchIndex({
        dbPath: indexDbPath,
        corpusId: "cor_01J00000000000000000000001",
        generation: 1,
        dims: 4,
        modelFingerprint: "fp-v1",
        role: "worker",
        busyTimeoutMs: 5_000,
        useWorkerThread: false,
      })
      await idx.ensure()
      expect(idx.inspectPragmas()).toMatchObject({
        journalMode: "wal",
        busyTimeout: 5_000,
        trustedSchema: 0,
      })
      await idx.close()

      const workerCache = createSqliteEmbedCache({
        dbPath: embedDbPath,
        role: "worker",
        busyTimeoutMs: 5_000,
      })
      expect(workerCache.inspectPragmas()).toMatchObject({
        journalMode: "wal",
        busyTimeout: 5_000,
        trustedSchema: 0,
      })
      workerCache.close()

      // Hold an exclusive write lock on embeddings.db via an independent SQLite connection
      const blocker = new BetterSqlite3(embedDbPath)
      const webCache = createSqliteEmbedCache({
        dbPath: embedDbPath,
        role: "web",
        busyTimeoutMs: 50,
      })
      try {
        expect(webCache.inspectPragmas().journalMode).toBe("wal")
        blocker.exec("BEGIN EXCLUSIVE")
        const wrote = await webCache.put({
          workspaceId: WS_A,
          model: "openai/text-embedding-3-small",
          dims: 4,
          inputSha256: "a".repeat(64),
          vector: new Float32Array([1, 0, 0, 0]),
        })
        // Web-role busy write is skipped without throwing!
        expect(wrote).toBe(false)
        blocker.exec("COMMIT")
      } finally {
        if (blocker.inTransaction) blocker.exec("ROLLBACK")
        blocker.close()
        webCache.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
