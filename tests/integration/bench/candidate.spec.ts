import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import type { VectorCandidate, VectorRecord } from "../../../bench/vector/candidate"
import { createSqliteVecCandidate } from "../../../bench/vector/sqlite-vec"

const tempDirs: string[] = []

function makeDbPath(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cand-"))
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

const SEED_RECORDS: readonly VectorRecord[] = [
  {
    id: "itv_01J00000000000000000000001",
    workspaceId: "ws_alpha",
    kind: "chart",
    vector: new Float32Array([1, 0, 0, 0]),
  },
  {
    id: "itv_01J00000000000000000000002",
    workspaceId: "ws_beta",
    kind: "chart",
    vector: new Float32Array([0.99, 0.1, 0, 0]),
  },
  {
    id: "itv_01J00000000000000000000003",
    workspaceId: "ws_alpha",
    kind: "table",
    vector: new Float32Array([0.95, 0.3, 0, 0]),
  },
  {
    id: "itv_01J00000000000000000000004",
    workspaceId: "ws_alpha",
    kind: "chart",
    vector: new Float32Array([0, 1, 0, 0]),
  },
]

describe("bench/vector/candidate sqlite-vec", () => {
  it("AC-96@M1: sqlite-vec runs through the candidate interface", async () => {
    for (const layout of ["partition-key", "table-per-workspace"] as const) {
      const candidate: VectorCandidate = createSqliteVecCandidate({
        dbPath: makeDbPath(`${layout}.db`),
        dims: 4,
        layout,
      })

      try {
        await candidate.upsert(SEED_RECORDS)

        const wsFiltered = await candidate.query(new Float32Array([1, 0, 0, 0]), 10, {
          workspaceId: "ws_alpha",
        })
        expect(wsFiltered.map((h) => h.id)).toEqual([
          "itv_01J00000000000000000000001",
          "itv_01J00000000000000000000003",
          "itv_01J00000000000000000000004",
        ])

        const wsAndKind = await candidate.query(new Float32Array([1, 0, 0, 0]), 10, {
          workspaceId: "ws_alpha",
          kind: "chart",
        })
        expect(wsAndKind.map((h) => h.id)).toEqual([
          "itv_01J00000000000000000000001",
          "itv_01J00000000000000000000004",
        ])

        const deleted = await candidate.deleteIds(["itv_01J00000000000000000000001"])
        expect(deleted).toBe(1)

        const afterDelete = await candidate.query(new Float32Array([1, 0, 0, 0]), 10, {
          workspaceId: "ws_alpha",
          kind: "chart",
        })
        expect(afterDelete.map((h) => h.id)).toEqual(["itv_01J00000000000000000000004"])

        await candidate.rebuild([
          {
            id: "itv_01J00000000000000000000009",
            workspaceId: "ws_gamma",
            kind: "chart",
            vector: new Float32Array([0, 0, 1, 0]),
          },
        ])

        const afterRebuildOld = await candidate.query(new Float32Array([1, 0, 0, 0]), 10, {
          workspaceId: "ws_alpha",
        })
        expect(afterRebuildOld).toEqual([])

        const afterRebuildNew = await candidate.query(new Float32Array([0, 0, 1, 0]), 5, {
          workspaceId: "ws_gamma",
        })
        expect(afterRebuildNew.map((h) => h.id)).toEqual(["itv_01J00000000000000000000009"])
      } finally {
        await candidate.close()
      }
    }
  })
})
