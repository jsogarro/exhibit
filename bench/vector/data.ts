import { createHash } from "node:crypto"

import type { VectorFilter, VectorRecord } from "./candidate"

export interface DatasetOptions {
  readonly n: number
  readonly dims: number
  readonly queries: number
  readonly seed: number
  readonly selectivity?: number
  readonly clusterCount?: number
  readonly workspaceCount?: number
}

export interface SyntheticDataset {
  readonly targetWorkspaceId: string
  readonly records: readonly VectorRecord[]
  readonly queries: readonly Float32Array[]
  readonly datasetChecksum: string
}

export interface ExactTopKOptions {
  readonly records: readonly VectorRecord[]
  readonly query: Float32Array
  readonly k: number
  readonly filter?: VectorFilter
}

export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = copy[i]
    copy[i] = copy[j]
    copy[j] = tmp
  }
  return copy
}

function normalize(input: Float32Array): Float32Array {
  const out = new Float32Array(input.length)
  let sumSq = 0
  for (const val of input) {
    sumSq += val * val
  }
  const norm = Math.sqrt(sumSq)
  if (norm === 0) {
    out[0] = 1
    return out
  }
  for (let i = 0; i < input.length; i += 1) {
    out[i] = input[i] / norm
  }
  return out
}

function buildClusterCentroids(count: number, dims: number, rng: () => number): Float32Array[] {
  const centroids: Float32Array[] = []
  for (let c = 0; c < count; c += 1) {
    const v = new Float32Array(dims)
    for (let d = 0; d < dims; d += 1) {
      v[d] = rng() * 2 - 1
    }
    centroids.push(normalize(v))
  }
  return centroids
}

function perturbVector(base: Float32Array, scale: number, rng: () => number): Float32Array {
  const out = new Float32Array(base.length)
  for (let i = 0; i < base.length; i += 1) {
    out[i] = base[i] + (rng() * 2 - 1) * scale
  }
  return normalize(out)
}

function formatItemId(index: number): string {
  return `itv_${index.toString(36).toUpperCase().padStart(26, "0")}`
}

function pickOtherWorkspace(index: number, workspaceCount: number): string {
  // Zipf-like skew: smaller buckets hold more items without touching ws_target.
  const bucket = Math.floor(Math.pow(index % workspaceCount, 1.35)) % workspaceCount
  return `ws_${String(bucket + 1).padStart(4, "0")}`
}

function computeDatasetChecksum(
  records: readonly VectorRecord[],
  queries: readonly Float32Array[],
): string {
  const hash = createHash("sha256")
  for (const r of records) {
    hash.update(`${r.id}:${r.workspaceId}:${r.vector[0].toFixed(6)}\n`)
  }
  for (const q of queries) {
    hash.update(`q:${q[0].toFixed(6)}\n`)
  }
  return hash.digest("hex")
}

export function generateSyntheticDataset(options: DatasetOptions): SyntheticDataset {
  const { n, dims, queries: queryCount, seed } = options
  const selectivity = options.selectivity ?? 0.01
  const clusterCount = options.clusterCount ?? Math.min(64, Math.max(8, Math.floor(Math.sqrt(n))))
  const workspaceCount = options.workspaceCount ?? 50
  const targetWorkspaceId = "ws_target"
  const targetCount = Math.max(1, Math.round(n * selectivity))

  const rng = createRng(seed)
  const centroids = buildClusterCentroids(clusterCount, dims, rng)
  const rawRecords: VectorRecord[] = []
  for (let i = 0; i < n; i += 1) {
    const centroid = centroids[i % clusterCount]
    const workspaceId = i < targetCount ? targetWorkspaceId : pickOtherWorkspace(i, workspaceCount)
    rawRecords.push({
      id: formatItemId(i),
      workspaceId,
      kind: i % 3 === 0 ? "table" : "chart",
      vector: perturbVector(centroid, 0.18, rng),
    })
  }

  const records = seededShuffle(rawRecords, rng)
  const queryPool = seededShuffle(records, rng)
  const queries = Array.from({ length: queryCount }, (_, q) =>
    perturbVector(queryPool[q % queryPool.length].vector, 0.08, rng),
  )

  return {
    targetWorkspaceId,
    records,
    queries,
    datasetChecksum: computeDatasetChecksum(records, queries),
  }
}

export function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 1 : 1 - dot / denom
}

export function exactTopK(options: ExactTopKOptions): string[] {
  const { records, query, k, filter } = options
  const scored: { readonly id: string; readonly distance: number }[] = []
  for (const r of records) {
    if (filter?.workspaceId !== undefined && r.workspaceId !== filter.workspaceId) {
      continue
    }
    if (filter?.kind !== undefined && r.kind !== filter.kind) {
      continue
    }
    scored.push({ id: r.id, distance: cosineDistance(r.vector, query) })
  }
  scored.sort((a, b) => a.distance - b.distance || a.id.localeCompare(b.id))
  return scored.slice(0, k).map((s) => s.id)
}
