import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createSqliteEmbedCache } from "../../../core/adapters/embed-cache"
import { nodeHasher } from "../../../core/adapters/hash"
import type { Id } from "../../../core/domain/ids"

const WS_A = "ws_01J00000000000000000000001" as Id<"ws">
const DV_1 = "dv_01J00000000000000000000001" as Id<"dv">
const DV_2 = "dv_01J00000000000000000000002" as Id<"dv">

describe("embedding cache and owner tracking", () => {
  it("AC-42: reindexing unchanged text with an unchanged model makes zero embedding calls; a model change re-embeds", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ecache-"))
    try {
      const cache = createSqliteEmbedCache({
        dbPath: path.join(dir, "embeddings.db"),
        role: "worker",
      })
      let embedCalls = 0
      const embedWithCache = async (text: string, model: string, dims: number): Promise<Float32Array> => {
        const inputSha256 = nodeHasher.sha256(text)
        const hit = await cache.get({ workspaceId: WS_A, model, dims, inputSha256 })
        if (hit) return hit
        embedCalls += 1
        const vec = new Float32Array(dims).fill(embedCalls)
        await cache.putWithOwner({
          workspaceId: WS_A,
          documentVersionId: DV_1,
          model,
          dims,
          inputSha256,
          vector: vec,
        })
        return vec
      }

      const v1 = await embedWithCache("revenue grew 12%", "openai/text-embedding-3-small", 4)
      expect(embedCalls).toBe(1)

      // Same text + same model -> zero embedding calls
      const v2 = await embedWithCache("revenue grew 12%", "openai/text-embedding-3-small", 4)
      expect(embedCalls).toBe(1)
      expect(Array.from(v2)).toEqual(Array.from(v1))

      // Model change -> re-embeds
      await embedWithCache("revenue grew 12%", "local/nomic-embed-text", 4)
      expect(embedCalls).toBe(2)

      cache.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("AC-36: index.vectors writes one owner row per cache row it uses, in the same embeddings.db transaction", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ecache-owner-"))
    const dbPath = path.join(dir, "embeddings.db")
    try {
      const inputSha256 = nodeHasher.sha256("shared financial chart text")
      const vec = new Float32Array([0.1, 0.2, 0.3, 0.4])

      // Crash between cache write and owner write leaves neither committed
      const crashCache = createSqliteEmbedCache({
        dbPath,
        role: "worker",
        onStatementForTest: (stage) => {
          if (stage === "after_cache_write") {
            throw new Error("simulated crash before owner insert")
          }
        },
      })
      await expect(
        crashCache.putWithOwner({
          workspaceId: WS_A,
          documentVersionId: DV_1,
          model: "openai/text-embedding-3-small",
          dims: 4,
          inputSha256,
          vector: vec,
        }),
      ).rejects.toThrow("simulated crash before owner insert")
      crashCache.close()

      const inspectDb = new BetterSqlite3(dbPath, { readonly: true })
      try {
        const cacheCount = (inspectDb.prepare("select count(*) as c from embed_cache").get() as { c: number }).c
        const ownerCount = (inspectDb.prepare("select count(*) as c from owner").get() as { c: number }).c
        expect(cacheCount).toBe(0)
        expect(ownerCount).toBe(0)
      } finally {
        inspectDb.close()
      }

      // Successful write by DV_1, then cache hit reused by DV_2 still records DV_2's owner row
      const cache = createSqliteEmbedCache({ dbPath, role: "worker" })
      await cache.putWithOwner({
        workspaceId: WS_A,
        documentVersionId: DV_1,
        model: "openai/text-embedding-3-small",
        dims: 4,
        inputSha256,
        vector: vec,
      })
      await cache.putWithOwner({
        workspaceId: WS_A,
        documentVersionId: DV_2,
        model: "openai/text-embedding-3-small",
        dims: 4,
        inputSha256,
        vector: vec,
      })

      const dv1Owners = await cache.listOwners(WS_A, DV_1)
      const dv2Owners = await cache.listOwners(WS_A, DV_2)
      expect(dv1Owners).toHaveLength(1)
      expect(dv2Owners).toHaveLength(1)
      expect(dv2Owners[0].inputSha256).toBe(inputSha256)
      cache.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
