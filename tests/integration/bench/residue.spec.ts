import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { probePurgeResidue } from "../../../bench/vector/metrics"

const tempDirs: string[] = []

function makeDbPath(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-res-"))
  tempDirs.push(dir)
  return path.join(dir, name)
}

function countPatternBytes(filePath: string, needle: Buffer): number {
  if (!existsSync(filePath)) {
    return 0
  }
  const buf = readFileSync(filePath)
  let count = 0
  let offset = 0
  while (offset <= buf.length - needle.length) {
    const idx = buf.indexOf(needle, offset)
    if (idx === -1) {
      break
    }
    count += 1
    offset = idx + 1
  }
  return count
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("bench/vector/metrics purge residue probe", () => {
  it("AC-96@M1: the residue probe finds the planted float pattern before deletion and reports its count after compaction", () => {
    const dbPath = makeDbPath("index.db")
    const result = probePurgeResidue({ dbPath, dims: 8 })

    expect(result.beforeCount).toBeGreaterThan(0)

    const needle = Buffer.from(result.plantedBytesHex, "hex")
    const manualAfterCount =
      countPatternBytes(dbPath, needle) + countPatternBytes(`${dbPath}-wal`, needle)
    expect(result.afterCount).toBe(manualAfterCount)

    expect(result.beforeVectorHits.length).toBeGreaterThan(0)
    expect(result.afterVectorHits).toEqual(result.beforeVectorHits)
    expect(result.beforeFtsHits.length).toBeGreaterThan(0)
    expect(result.afterFtsHits).toEqual(result.beforeFtsHits)
    expect(result.keptHitsMatch).toBe(true)
  })
})
