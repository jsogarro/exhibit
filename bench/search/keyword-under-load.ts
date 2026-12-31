import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

import { createSqliteSearchIndex } from "../../core/adapters/search-sqlite"
import type { Id } from "../../core/domain/ids"

export interface KeywordUnderLoadResult {
  readonly schemaVersion: "cs.bench.keyword-under-load/1"
  readonly vectorCount: number
  readonly dims: number
  readonly keywordSamples: number
  readonly keywordP50Ms: number
  readonly keywordP95Ms: number
  readonly keywordMaxMs: number
  readonly vectorScansCompleted: number
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return Math.round(sorted[idx] * 1000) / 1000
}

function makeSyntheticVec(seed: number, dims: number): Float32Array {
  const vec = new Float32Array(dims)
  let s = seed >>> 0
  let normSq = 0
  for (let i = 0; i < dims; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const v = ((s >>> 8) / 16_777_216) * 2 - 1
    vec[i] = v
    normSq += v * v
  }
  const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 1
  for (let i = 0; i < dims; i += 1) vec[i] *= inv
  return vec
}

async function seedBenchCorpus(
  idx: ReturnType<typeof createSqliteSearchIndex>,
  params: { readonly vectorCount: number; readonly dims: number; readonly corpusId: string; readonly wsId: Id<"ws"> },
): Promise<void> {
  const docId = "doc_01J00000000000000000000001" as Id<"doc">
  const dvId = "dv_01J00000000000000000000001" as Id<"dv">
  const itmId = "itm_01J00000000000000000000001" as Id<"itm">
  const chunk = 500
  for (let base = 0; base < params.vectorCount; base += chunk) {
    const end = Math.min(params.vectorCount, base + chunk)
    const batch = []
    for (let i = base; i < end; i += 1) {
      const suffix = String(i + 1).padStart(10, "0")
      const kind: "chart" | "table" = i % 2 === 0 ? "chart" : "table"
      batch.push({
        docId: `itv_01J0000000000000${suffix}` as Id<"itv">,
        workspaceId: params.wsId,
        corpusId: params.corpusId,
        documentId: docId,
        documentVersionId: dvId,
        itemId: itmId,
        kind,
        title: `Financial Metric ${suffix}`,
        text: `financial stability revenue capital liquidity ${suffix}`,
        vector: makeSyntheticVec(i + 1, params.dims),
      })
    }
    await idx.upsert(batch)
  }
}

async function measureKeywordUnderVectorLoad(
  idx: ReturnType<typeof createSqliteSearchIndex>,
  params: { readonly wsId: Id<"ws">; readonly dims: number; readonly keywordSamples: number },
): Promise<{ readonly sorted: readonly number[]; readonly vectorScansCompleted: number }> {
  const state = { running: true, vectorScansCompleted: 0 }
  const qVec = makeSyntheticVec(999, params.dims)
  const vecLoop = (async () => {
    while (state.running) {
      await idx.queryVector({ vector: qVec, arm: "vector", filter: { workspaceId: params.wsId }, limit: 20 })
      state.vectorScansCompleted += 1
    }
  })()
  const latencies: number[] = []
  for (let i = 0; i < params.keywordSamples; i += 1) {
    const start = performance.now()
    await idx.queryText({ text: "financial stability capital", filter: { workspaceId: params.wsId }, limit: 20 })
    latencies.push(performance.now() - start)
  }
  state.running = false
  await vecLoop
  return { sorted: latencies.toSorted((a, b) => a - b), vectorScansCompleted: state.vectorScansCompleted }
}

export async function runKeywordUnderLoadBench(opts: {
  readonly vectorCount?: number
  readonly dims?: number
  readonly keywordSamples?: number
} = {}): Promise<KeywordUnderLoadResult> {
  const vectorCount = opts.vectorCount ?? 50_000
  const dims = opts.dims ?? 256
  const keywordSamples = opts.keywordSamples ?? 50
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-kw-load-"))
  const corpusId = "cor_01J00000000000000000000001"
  const wsId = "ws_01J00000000000000000000001" as Id<"ws">
  const idx = createSqliteSearchIndex({
    dbPath: path.join(dir, "index.db"), corpusId, generation: 1, dims,
    modelFingerprint: `bench:${String(dims)}`, useWorkerThread: true, vectorTimeoutMs: 30_000,
  })
  try {
    await idx.ensure()
    await seedBenchCorpus(idx, { vectorCount, dims, corpusId, wsId })
    const { sorted, vectorScansCompleted } = await measureKeywordUnderVectorLoad(idx, { wsId, dims, keywordSamples })
    return {
      schemaVersion: "cs.bench.keyword-under-load/1", vectorCount, dims, keywordSamples,
      keywordP50Ms: percentile(sorted, 50), keywordP95Ms: percentile(sorted, 95), keywordMaxMs: percentile(sorted, 100),
      vectorScansCompleted,
    }
  } finally {
    await idx.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const argv = process.argv.slice(2)
  const outIdx = argv.indexOf("--out")
  const nIdx = argv.indexOf("--n")
  const dimsIdx = argv.indexOf("--dims")
  const result = await runKeywordUnderLoadBench({
    vectorCount: nIdx >= 0 && argv[nIdx + 1] ? Number(argv[nIdx + 1]) : 50_000,
    dims: dimsIdx >= 0 && argv[dimsIdx + 1] ? Number(argv[dimsIdx + 1]) : 256,
  })
  const text = `${JSON.stringify(result, null, 2)}\n`
  if (outIdx >= 0 && argv[outIdx + 1]) {
    writeFileSync(path.resolve(argv[outIdx + 1]), text, "utf8")
  } else {
    process.stdout.write(text)
  }
}
