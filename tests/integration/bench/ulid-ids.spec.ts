import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createSqliteVecCandidate } from "../../../bench/vector/sqlite-vec"

const tempDirs: string[] = []

function makeDbPath(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ulid-"))
  tempDirs.push(dir)
  return path.join(dir, name)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("P0 sqlite-vec ULID ids", () => {
  it("P0: prefixed ULID ids round-trip through sqlite-vec", async () => {
    const idA = "itv_01ARZ3NDEKTSV4RRFFQ69G5FAV"
    const idB = "itv_01ARZ3NDEKTSV4RRFFQ69G5FAW"
    expect(idA).toMatch(/^itv_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(idA).toHaveLength(30)

    const candidate = createSqliteVecCandidate({
      dbPath: makeDbPath("ulid.db"),
      dims: 4,
      layout: "partition-key",
    })
    try {
      await candidate.upsert([
        { id: idA, workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV", vector: new Float32Array([1, 0, 0, 0]) },
        { id: idB, workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV", vector: new Float32Array([0, 1, 0, 0]) },
      ])

      const hits = await candidate.query(new Float32Array([1, 0, 0, 0]), 2, {
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      })
      expect(hits.map((h) => h.id)).toEqual([idA, idB])

      const deleted = await candidate.deleteIds([idA])
      expect(deleted).toBe(1)

      const remaining = await candidate.query(new Float32Array([1, 0, 0, 0]), 2, {
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      })
      expect(remaining.map((h) => h.id)).toEqual([idB])
    } finally {
      await candidate.close()
    }
  })
})
