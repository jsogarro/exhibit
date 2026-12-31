import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import BetterSqlite3 from "better-sqlite3"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("prepareDataRoot", () => {
  it("AC-16: prepareDataRoot on an empty root and on a prepared root yields the same catalog and corpus.json", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-prep-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(77))

      const first = await prepareDataRoot(tmp, { clock, idGen })
      const corpusJsonFirst = readFileSync(first.corpusJsonPath, "utf8")
      const parsedFirst = JSON.parse(corpusJsonFirst) as {
        corpus_id: string
        schema_version: number
        created_at: string
      }

      const files = createSqliteCatalogFiles()
      const inspected = await files.inspect(first.catalogPath)
      expect(inspected.exists).toBe(true)
      expect(inspected.journalMode).toBe("wal")
      expect(inspected.corpus).toEqual({
        corpusId: parsedFirst.corpus_id,
        schemaVersion: parsedFirst.schema_version,
        createdAt: parsedFirst.created_at,
      })

      // Second call is an idempotent no-op
      const second = await prepareDataRoot(tmp, { clock, idGen })
      const corpusJsonSecond = readFileSync(second.corpusJsonPath, "utf8")
      expect(second.corpus).toEqual(first.corpus)
      expect(second.localUserId).toBe(first.localUserId)
      expect(second.defaultWorkspaceId).toBe(first.defaultWorkspaceId)
      expect(corpusJsonSecond).toBe(corpusJsonFirst)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("AC-12: two first starts that both read an empty catalog converge on one user and one workspace", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-boot-race-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(91))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const raw = new BetterSqlite3(prep.catalogPath)
      raw.exec("update app_user set deleted_at = '2026-12-24T12:00:00.000Z'; update workspace set slug = 'retired', deleted_at = '2026-12-24T12:00:00.000Z'")
      raw.close()

      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen, busyTimeoutMs: 2000 })
      try {
        const params = {
          createIds: () => ({ userId: idGen.next("usr"), workspaceId: idGen.next("ws") }),
          nowIso: clock.now().toISOString(),
        }
        const [a, b] = await Promise.all([store.ensureLocalBootstrap(params), store.ensureLocalBootstrap(params)])
        expect(b.userId).toBe(a.userId)
        expect(b.workspaceId).toBe(a.workspaceId)
      } finally {
        store.close()
      }
      const check = new BetterSqlite3(prep.catalogPath, { readonly: true })
      const live = check.prepare("select (select count(*) from app_user where deleted_at is null) as users, (select count(*) from workspace where deleted_at is null) as workspaces").get()
      check.close()
      expect(live).toEqual({ users: 1, workspaces: 1 })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
