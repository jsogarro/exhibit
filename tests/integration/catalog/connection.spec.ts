import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"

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

describe("SQLite connection pragmas", () => {
  it("AC-16: every connection handed out has journal_mode wal, synchronous FULL, foreign_keys on and trusted_schema off", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-conn-"))
    try {
      const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
      const idGen = createIdGen(clock, seededEntropy(41))
      const prep = await prepareDataRoot(tmp, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen })

      try {
        const writePragmas = await store.writer.write((db) => ({
          journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
          synchronous: Number(db.pragma("synchronous", { simple: true })),
          foreignKeys: Number(db.pragma("foreign_keys", { simple: true })),
          trustedSchema: Number(db.pragma("trusted_schema", { simple: true })),
        }))
        expect(writePragmas).toEqual({
          journalMode: "wal",
          synchronous: 2,
          foreignKeys: 1,
          trustedSchema: 0,
        })

        const readPragmas = store.writer.readOnly((db) => ({
          journalMode: String(db.pragma("journal_mode", { simple: true })).toLowerCase(),
          synchronous: Number(db.pragma("synchronous", { simple: true })),
          foreignKeys: Number(db.pragma("foreign_keys", { simple: true })),
          trustedSchema: Number(db.pragma("trusted_schema", { simple: true })),
        }))
        expect(readPragmas).toEqual({
          journalMode: "wal",
          synchronous: 2,
          foreignKeys: 1,
          trustedSchema: 0,
        })
      } finally {
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
