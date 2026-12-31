import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { probeKeywordLayout } from "../../../bench/vector/metrics"

const tempDirs: string[] = []

function makeDbPath(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-fts-"))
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

describe("bench/vector/metrics keyword layout probe", () => {
  it("AC-96@M1: the keyword-layout probe reports the table count, open time and file size it created", () => {
    const threeWs = probeKeywordLayout({
      dbPath: makeDbPath("three.db"),
      workspaceCount: 3,
      docsPerWorkspace: 2,
    })
    expect(threeWs.workspaceCount).toBe(3)
    expect(threeWs.ftsTableCount).toBe(3)
    expect(threeWs.openTimeMs).toBeGreaterThanOrEqual(0)
    expect(threeWs.fileSizeBytes).toBeGreaterThan(0)

    const zeroWs = probeKeywordLayout({
      dbPath: makeDbPath("zero.db"),
      workspaceCount: 0,
      docsPerWorkspace: 0,
    })
    expect(zeroWs.workspaceCount).toBe(0)
    expect(zeroWs.ftsTableCount).toBe(0)
    expect(zeroWs.fileSizeBytes).toBe(0)
  })
})
