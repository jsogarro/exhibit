import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createConcurrentQueryPool, runVectorBenchmark, validateBenchmarkResult } from "../../../bench/vector/run"
import { generateSyntheticDataset } from "../../../bench/vector/data"
import { createSqliteVecCandidate } from "../../../bench/vector/sqlite-vec"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("bench/vector/run reproducibility", () => {
  it("AC-96@M1: the same seed gives the same recall numbers and a schema-valid result file", async () => {
    const dir = makeTempDir("exhibit-repro-")
    const outA = path.join(dir, "run-a.json")
    const outB = path.join(dir, "run-b.json")

    const resA = await runVectorBenchmark({
      dims: [256],
      n: 1000,
      queries: 5,
      seed: 7,
      clients: 2,
      repetitions: 1,
      layout: "partition-key",
      outPath: outA,
    })
    const resB = await runVectorBenchmark({
      dims: [256],
      n: 1000,
      queries: 5,
      seed: 7,
      clients: 2,
      repetitions: 1,
      layout: "partition-key",
      outPath: outB,
    })

    expect(existsSync(outA)).toBe(true)
    expect(existsSync(outB)).toBe(true)

    const parsedA = JSON.parse(readFileSync(outA, "utf8")) as unknown
    const parsedB = JSON.parse(readFileSync(outB, "utf8")) as unknown

    const schemaPath = path.resolve("bench/vector/result.schema.json")
    expect(existsSync(schemaPath)).toBe(true)

    const validA = validateBenchmarkResult(parsedA, schemaPath)
    const validB = validateBenchmarkResult(parsedB, schemaPath)
    expect(validA.ok, validA.errors.join("; ")).toBe(true)
    expect(validB.ok, validB.errors.join("; ")).toBe(true)

    expect(resA.recall).toEqual(resB.recall)
    expect(resA.runs[0].recall.unfilteredAt10).toBe(resB.runs[0].recall.unfilteredAt10)
    expect(resA.runs[0].recall.filtered1PctAt10).toBe(resB.runs[0].recall.filtered1PctAt10)
    expect(resA.runs[0].datasetChecksum).toBe(resB.runs[0].datasetChecksum)
    expect(resA.hardware.platform).toBe(process.platform)
    expect(resA.hardware.nodeVersion).toBe(process.version)
    expect(resA.versions.sqliteVec.length).toBeGreaterThan(0)
  })

  it("AC-96@M1: the partition-key layout also times unfiltered queries from 5 concurrent clients", async () => {
    const dir = makeTempDir("exhibit-unfiltered-")
    const res = await runVectorBenchmark({
      dims: [256], n: 1000, queries: 5, seed: 7, clients: 5, repetitions: 2, layout: "partition-key", outPath: path.join(dir, "run.json"),
    })
    const unfiltered = res.runs[0].latencyMs.unfilteredConcurrentClients
    expect(unfiltered?.clients).toBe(5)
    expect(unfiltered?.p95).toBeGreaterThan(0)
    const valid = validateBenchmarkResult(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")) as unknown, path.resolve("bench/vector/result.schema.json"))
    expect(valid.ok, valid.errors.join("; ")).toBe(true)
  })

  it("reuses one worker pool across filtered and unfiltered query rounds", async () => {
    const dir = makeTempDir("exhibit-pool-")
    const dbPath = path.join(dir, "pool.db")
    const ds = generateSyntheticDataset({ n: 200, dims: 32, queries: 4, seed: 7, selectivity: 0.05 })
    const cand = createSqliteVecCandidate({ dbPath, dims: 32, layout: "partition-key" })
    await cand.upsert(ds.records)
    await cand.close()

    const pool = createConcurrentQueryPool({ dbPath, layout: "partition-key", clients: 2 })
    try {
      expect(pool.workerCount).toBe(2)
      const filt = await pool.run({ workspaceId: ds.targetWorkspaceId, queries: ds.queries, k: 5 })
      const unf = await pool.run({ workspaceId: null, queries: ds.queries, k: 5 })
      expect(filt).toHaveLength(2 * ds.queries.length)
      expect(unf).toHaveLength(2 * ds.queries.length)
      for (const ms of [...filt, ...unf]) expect(ms).toBeGreaterThan(0)
    } finally {
      await pool.close()
    }
  })
})
