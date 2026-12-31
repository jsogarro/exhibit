import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { runThousandPagesPurgeBench } from "../../../bench/purge/thousand-pages"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("purge/thousand-pages", () => {
  it("AC-36: [r7#6] purging the 1,000-page bench document keeps every blob-step transaction under CS_DB_BUSY_TIMEOUT_MS", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-1000p-"))
    dirs.push(dir)
    const busyTimeoutMs = 5_000
    const result = await runThousandPagesPurgeBench({ dataRoot: dir, pageCount: 1_000, busyTimeoutMs })

    expect(result.totalBlobHashes).toBeGreaterThanOrEqual(1_000)
    expect(result.batchSizes.length).toBeGreaterThanOrEqual(10)
    expect(Math.max(...result.batchSizes)).toBeLessThanOrEqual(100)
    expect(result.maxBatchHoldMs).toBeLessThan(busyTimeoutMs)
    expect(result.remainingTombstoneBlobs).toBe(0)
  }, 30_000)
})
