import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"

import { quantizeInt8, rescoreCount } from "../../core/adapters/search-sqlite/vector-quantize"
import type { VectorCandidate, VectorLayout } from "./candidate"
import { exactTopK, generateSyntheticDataset, type SyntheticDataset } from "./data"
import { iqr, median, percentile, recallAtK } from "./metrics"
import { createSqliteVecCandidate, getSqliteVecVersion } from "./sqlite-vec"

export interface RunBenchmarkOptions {
  readonly dims: readonly number[]; readonly n?: number; readonly queries?: number; readonly seed?: number
  readonly selectivity?: number; readonly clients?: number; readonly repetitions?: number
  readonly layout?: VectorLayout; readonly outPath?: string
}
export interface RecallSummary { readonly unfilteredAt10: number; readonly unfilteredAt50: number; readonly filtered1PctAt10: number; readonly filtered1PctAt50: number }
interface LatencySummary { readonly p50: number; readonly p95: number; readonly p99: number; readonly iqr: number }
export interface DimBenchmarkRun {
  readonly dims: number; readonly layout: VectorLayout; readonly datasetChecksum: string; readonly recall: RecallSummary
  readonly latencyMs: { readonly singleClient: LatencySummary; readonly concurrentClients: LatencySummary & { readonly clients: number }; readonly unfilteredConcurrentClients?: LatencySummary & { readonly clients: number } }
  readonly write: { readonly bulkUpsertRowsPerSec: number; readonly singleUpsertMs: number; readonly deleteByIdsMs: number }
  readonly rebuildMs: number; readonly diskBytes: number; readonly diskBytesPerVector: number; readonly rssBytes: number
}
export interface VectorBenchmarkResult {
  readonly schemaVersion: "cs.bench.vector/1"; readonly generatedAt: string; readonly seed: number
  readonly hardware: { readonly platform: string; readonly arch: string; readonly cpus: number; readonly cpuModel: string; readonly totalMemoryBytes: number; readonly nodeVersion: string }
  readonly versions: { readonly sqliteVec: string; readonly betterSqlite3: string; readonly node: string }
  readonly config: { readonly dims: readonly number[]; readonly n: number; readonly queries: number; readonly k: number; readonly selectivity: number; readonly clients: number; readonly layout: VectorLayout; readonly repetitions: number }
  readonly recall: Readonly<Record<string, RecallSummary>>; readonly runs: readonly DimBenchmarkRun[]
}
interface JsonSchemaNode {
  readonly type?: string; readonly enum?: readonly unknown[]; readonly minimum?: number; readonly maximum?: number
  readonly required?: readonly string[]; readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly additionalProperties?: boolean | JsonSchemaNode; readonly items?: JsonSchemaNode
}

const WORKER_QUERY_CODE = [
  'const { parentPort, workerData } = require("node:worker_threads");',
  'const { performance } = require("node:perf_hooks");',
  'const Database = require("better-sqlite3"); const sqliteVec = require("sqlite-vec");',
  'const db = new Database(workerData.dbPath, { readonly: true }); sqliteVec.load(db);',
  'const stmts = new Map();',
  'const tpw = workerData.layout === "table-per-workspace";',
  'const exactStmt = tpw ? null : db.prepare("SELECT vec_distance_cosine(embedding, ?) AS distance FROM vec_items WHERE id = ?");',
  'function stmtFor(workspaceId) {',
  '  const key = tpw ? "tpw:" + workspaceId : workspaceId === null ? "pk:unf" : "pk:filt";',
  '  let s = stmts.get(key);',
  '  if (!s) {',
  '    const sql = tpw ? "SELECT id, distance FROM \\"vec_ws_" + workspaceId + "\\" WHERE embedding MATCH ? AND k = ?" : workspaceId === null ? "SELECT id FROM vec_items WHERE embedding_q MATCH vec_int8(?) AND k = ?" : "SELECT id FROM vec_items WHERE embedding_q MATCH vec_int8(?) AND k = ? AND workspace_id = ?";',
  '    s = db.prepare(sql); stmts.set(key, s);',
  '  }',
  '  return s;',
  '}',
  'function runOne(stmt, workspaceId, vec, quant, k, msg) {',
  '  if (tpw) return stmt.all(vec, k);',
  '  const rows = workspaceId === null ? stmt.all(quant, msg.stage1k) : stmt.all(quant, msg.stage1k, workspaceId);',
  '  return rows.map((r) => ({ id: r.id, distance: exactStmt.get(vec, r.id).distance })).sort((a, b) => a.distance - b.distance).slice(0, k);',
  '}',
  'parentPort.on("message", (msg) => {',
  '  if (msg.type === "close") { db.close(); parentPort.postMessage({ id: msg.id, latencies: [] }); parentPort.close(); return; }',
  '  const stmt = stmtFor(msg.workspaceId); const latencies = [];',
  '  msg.queries.forEach((raw, i) => { const vec = new Float32Array(raw); const quant = new Int8Array(msg.quantized[i]); const t0 = performance.now(); runOne(stmt, msg.workspaceId, vec, quant, msg.k, msg); latencies.push(performance.now() - t0); });',
  '  parentPort.postMessage({ id: msg.id, latencies });',
  '});',
].join("\n")

const avg = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, x) => a + x, 0) / xs.length)
const summarizeLatencies = (s: readonly number[]): LatencySummary => ({ p50: median(s), p95: percentile(s, 95), p99: percentile(s, 99), iqr: iqr(s) })

function readBetterSqliteVersion(): string {
  const pkgPath = path.resolve("node_modules/better-sqlite3/package.json")
  return existsSync(pkgPath)
    ? ((JSON.parse(readFileSync(pkgPath, "utf8")) as { readonly version?: string }).version ?? "unknown")
    : "unknown"
}

export interface ConcurrentQueryPool {
  readonly workerCount: number
  run(opts: { readonly workspaceId: string | null; readonly queries: readonly Float32Array[]; readonly k: number }): Promise<number[]>
  close(): Promise<void>
}

interface PoolSlot {
  readonly worker: Worker
  readonly pending: Map<number, { readonly resolve: (latencies: number[]) => void; readonly reject: (err: Error) => void }>
  readonly exitPromise: Promise<void>
  readonly markClosing: () => void
}

function createPoolSlot(dbPath: string, layout: VectorLayout): PoolSlot {
  const worker = new Worker(WORKER_QUERY_CODE, { eval: true, workerData: { dbPath, layout } })
  const pending = new Map<number, { readonly resolve: (latencies: number[]) => void; readonly reject: (err: Error) => void }>()
  let resolveExit!: () => void
  const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve })
  let closing = false
  const rejectAll = (err: Error) => {
    for (const entry of pending.values()) entry.reject(err)
    pending.clear()
  }
  worker.on("message", (msg: { readonly id: number; readonly latencies: number[] }) => {
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    entry.resolve(msg.latencies)
  })
  worker.on("error", (err) => { rejectAll(err instanceof Error ? err : new Error(String(err))) })
  worker.on("exit", (code) => {
    if (!closing || code !== 0) rejectAll(new Error(`Worker exited ${String(code)}`))
    resolveExit()
  })
  return { worker, pending, exitPromise, markClosing: () => { closing = true } }
}

export function createConcurrentQueryPool(opts: {
  readonly dbPath: string; readonly layout: VectorLayout; readonly clients: number
}): ConcurrentQueryPool {
  const slots = Array.from({ length: opts.clients }, () => createPoolSlot(opts.dbPath, opts.layout))
  let nextReqId = 1
  const sendToSlot = (slot: PoolSlot, payload: Record<string, unknown>): Promise<number[]> => {
    const id = nextReqId
    nextReqId += 1
    return new Promise<number[]>((resolve, reject) => {
      slot.pending.set(id, { resolve, reject })
      slot.worker.postMessage({ ...payload, id }, [])
    })
  }
  return {
    workerCount: slots.length,
    async run(runOpts) {
      const serialized = runOpts.queries.map((q) => Array.from(q))
      const quantized = runOpts.queries.map((q) => Array.from(quantizeInt8(q)))
      const chunks = await Promise.all(
        slots.map((slot) => sendToSlot(slot, { type: "query", workspaceId: runOpts.workspaceId, queries: serialized, quantized, k: runOpts.k, stage1k: rescoreCount(runOpts.k + 1) })),
      )
      return chunks.flat()
    },
    async close() {
      await Promise.all(
        slots.map(async (slot) => {
          slot.markClosing()
          try { await sendToSlot(slot, { type: "close" }) } catch { await slot.worker.terminate() }
          await slot.exitPromise
        }),
      )
    },
  }
}

async function measureRecall(candidate: VectorCandidate, dataset: SyntheticDataset): Promise<RecallSummary> {
  const unf10: number[] = []; const unf50: number[] = []; const filt10: number[] = []; const filt50: number[] = []
  const filter = { workspaceId: dataset.targetWorkspaceId }
  for (const query of dataset.queries) {
    const exactUnf = exactTopK({ records: dataset.records, query, k: 50 })
    const candUnf = (await candidate.query(query, 50)).map((h) => h.id)
    unf10.push(recallAtK(exactUnf, candUnf, 10)); unf50.push(recallAtK(exactUnf, candUnf, 50))
    const exactFilt = exactTopK({ records: dataset.records, query, k: 50, filter })
    const candFilt = (await candidate.query(query, 50, filter)).map((h) => h.id)
    filt10.push(recallAtK(exactFilt, candFilt, 10)); filt50.push(recallAtK(exactFilt, candFilt, 50))
  }
  return { unfilteredAt10: avg(unf10), unfilteredAt50: avg(unf50), filtered1PctAt10: avg(filt10), filtered1PctAt50: avg(filt50) }
}

async function measureLatencies(opts: {
  readonly candidate: VectorCandidate; readonly dataset: SyntheticDataset; readonly dbPath: string
  readonly layout: VectorLayout; readonly clients: number; readonly repetitions: number
}): Promise<{ readonly single: LatencySummary; readonly concurrent: LatencySummary; readonly unfiltered: LatencySummary | null }> {
  const single: number[] = []; const concurrent: number[] = []; const unfiltered: number[] = []
  const discardFirst = opts.repetitions > 1
  const pool = createConcurrentQueryPool({ dbPath: opts.dbPath, layout: opts.layout, clients: opts.clients })
  try {
    for (let rep = 0; rep < opts.repetitions; rep += 1) {
      const repSingle: number[] = []
      for (const q of opts.dataset.queries) {
        const t0 = performance.now()
        await opts.candidate.query(q, 10, { workspaceId: opts.dataset.targetWorkspaceId })
        repSingle.push(performance.now() - t0)
      }
      const repConc = await pool.run({ workspaceId: opts.dataset.targetWorkspaceId, queries: opts.dataset.queries, k: 10 })
      // Unfiltered is the one-workspace install, where a query scans every vector; table-per-workspace has no such query.
      const repUnf = opts.layout === "partition-key"
        ? await pool.run({ workspaceId: null, queries: opts.dataset.queries, k: 10 })
        : []
      if (!discardFirst || rep > 0) { single.push(...repSingle); concurrent.push(...repConc); unfiltered.push(...repUnf) }
    }
  } finally {
    await pool.close()
  }
  return { single: summarizeLatencies(single), concurrent: summarizeLatencies(concurrent), unfiltered: unfiltered.length > 0 ? summarizeLatencies(unfiltered) : null }
}

async function runSingleDim(opts: {
  readonly dims: number; readonly n: number; readonly queryCount: number; readonly seed: number
  readonly selectivity: number; readonly clients: number; readonly repetitions: number; readonly layout: VectorLayout
}): Promise<DimBenchmarkRun> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "exhibit-p1-"))
  const dbPath = path.join(scratch, `bench-${String(opts.dims)}.db`)
  const dataset = generateSyntheticDataset({
    n: opts.n, dims: opts.dims, queries: opts.queryCount, seed: opts.seed, selectivity: opts.selectivity,
  })
  const candidate = createSqliteVecCandidate({ dbPath, dims: opts.dims, layout: opts.layout })
  try {
    const bulkStart = performance.now()
    await candidate.upsert(dataset.records)
    const bulkUpsertRowsPerSec = dataset.records.length / Math.max((performance.now() - bulkStart) / 1000, 1e-6)
    const sampleRec = dataset.records[0]
    const s0 = performance.now(); await candidate.upsert([sampleRec]); const singleUpsertMs = performance.now() - s0
    const d0 = performance.now(); await candidate.deleteIds([sampleRec.id]); const deleteByIdsMs = performance.now() - d0
    await candidate.upsert([sampleRec])
    const recall = await measureRecall(candidate, dataset)
    const lat = await measureLatencies({
      candidate, dataset, dbPath, layout: opts.layout, clients: opts.clients, repetitions: opts.repetitions,
    })
    const r0 = performance.now(); await candidate.rebuild(dataset.records); const rebuildMs = performance.now() - r0
    const diskBytes = existsSync(dbPath) ? statSync(dbPath).size : 0
    return {
      dims: opts.dims, layout: opts.layout, datasetChecksum: dataset.datasetChecksum, recall,
      latencyMs: {
        singleClient: lat.single, concurrentClients: { clients: opts.clients, ...lat.concurrent },
        ...(lat.unfiltered ? { unfilteredConcurrentClients: { clients: opts.clients, ...lat.unfiltered } } : {}),
      },
      write: { bulkUpsertRowsPerSec, singleUpsertMs, deleteByIdsMs },
      rebuildMs, diskBytes, diskBytesPerVector: dataset.records.length > 0 ? diskBytes / dataset.records.length : 0,
      rssBytes: process.memoryUsage().rss,
    }
  } finally {
    await candidate.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

export async function runVectorBenchmark(options: RunBenchmarkOptions): Promise<VectorBenchmarkResult> {
  const layout: VectorLayout = options.layout ?? "partition-key"
  const cfg = {
    dims: [...options.dims], n: options.n ?? 50_000, queries: options.queries ?? 50, k: 10,
    selectivity: options.selectivity ?? 0.01, clients: options.clients ?? 5, layout, repetitions: options.repetitions ?? 5,
  }
  const seed = options.seed ?? 7
  const runs: DimBenchmarkRun[] = []; const recall: Record<string, RecallSummary> = {}
  for (const dims of cfg.dims) {
    const run = await runSingleDim({
      dims, n: cfg.n, queryCount: cfg.queries, seed, selectivity: cfg.selectivity, clients: cfg.clients, repetitions: cfg.repetitions, layout: cfg.layout,
    })
    runs.push(run); recall[String(dims)] = run.recall
  }
  const cpus = os.cpus()
  const result: VectorBenchmarkResult = {
    schemaVersion: "cs.bench.vector/1", generatedAt: new Date().toISOString(), seed,
    hardware: {
      platform: process.platform, arch: process.arch, cpus: Math.max(1, cpus.length),
      cpuModel: cpus[0]?.model ?? "unknown", totalMemoryBytes: os.totalmem(), nodeVersion: process.version,
    },
    versions: { sqliteVec: getSqliteVecVersion(), betterSqlite3: readBetterSqliteVersion(), node: process.version },
    config: cfg, recall, runs,
  }
  if (options.outPath) {
    mkdirSync(path.dirname(path.resolve(options.outPath)), { recursive: true })
    writeFileSync(options.outPath, `${JSON.stringify(result, null, 2)}\n`, "utf8")
  }
  return result
}

interface ValidationCtx { readonly loc: string; readonly errors: string[] }

function validateNumber(value: unknown, schema: JsonSchemaNode, ctx: ValidationCtx): void {
  if (typeof value !== "number" || !Number.isFinite(value)) { ctx.errors.push(`${ctx.loc}: expected finite number`); return }
  if (schema.type === "integer" && !Number.isInteger(value)) ctx.errors.push(`${ctx.loc}: expected integer`)
  if (schema.minimum !== undefined && value < schema.minimum) ctx.errors.push(`${ctx.loc}: below minimum`)
  if (schema.maximum !== undefined && value > schema.maximum) ctx.errors.push(`${ctx.loc}: above maximum`)
}

function validateObject(value: unknown, schema: JsonSchemaNode, ctx: ValidationCtx): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) { ctx.errors.push(`${ctx.loc}: expected object`); return }
  const rec = value as Record<string, unknown>
  for (const key of schema.required ?? []) { if (!(key in rec)) ctx.errors.push(`${ctx.loc}: missing "${key}"`) }
  const props = schema.properties ?? {}
  for (const [key, childVal] of Object.entries(rec)) {
    const childCtx = { loc: `${ctx.loc}.${key}`, errors: ctx.errors }
    if (key in props) validateSchemaNode(childVal, props[key], childCtx)
    else if (schema.additionalProperties === false) ctx.errors.push(`${ctx.loc}: unexpected "${key}"`)
    else if (typeof schema.additionalProperties === "object") validateSchemaNode(childVal, schema.additionalProperties, childCtx)
  }
}

function validateArray(value: unknown, schema: JsonSchemaNode, ctx: ValidationCtx): void {
  if (!Array.isArray(value)) { ctx.errors.push(`${ctx.loc}: expected array`); return }
  if (!schema.items) return
  for (let i = 0; i < value.length; i += 1) validateSchemaNode(value[i], schema.items, { loc: `${ctx.loc}[${String(i)}]`, errors: ctx.errors })
}

function validateSchemaNode(value: unknown, schema: JsonSchemaNode, ctx: ValidationCtx): void {
  if (schema.enum && !schema.enum.includes(value)) { ctx.errors.push(`${ctx.loc}: invalid enum value`); return }
  if (schema.type === "string") { if (typeof value !== "string") ctx.errors.push(`${ctx.loc}: expected string`); return }
  if (schema.type === "number" || schema.type === "integer") { validateNumber(value, schema, ctx); return }
  if (schema.type === "object") { validateObject(value, schema, ctx); return }
  if (schema.type === "array") validateArray(value, schema, ctx)
}

export function validateBenchmarkResult(
  data: unknown, schemaPath = path.resolve("bench/vector/result.schema.json"),
): { readonly ok: boolean; readonly errors: readonly string[] } {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as JsonSchemaNode
  const errors: string[] = []
  validateSchemaNode(data, schema, { loc: "$", errors })
  return { ok: errors.length === 0, errors }
}

function readFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name)
  return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : undefined
}

async function runCli(argv: readonly string[]): Promise<void> {
  const dims = (readFlag(argv, "--dims") ?? "256,768,1536").split(",").map((s) => Number.parseInt(s.trim(), 10))
  const layout: VectorLayout = readFlag(argv, "--layout") === "table-per-workspace" ? "table-per-workspace" : "partition-key"
  const outPath = readFlag(argv, "--out")
  const res = await runVectorBenchmark({
    dims, n: Number.parseInt(readFlag(argv, "--n") ?? "50000", 10), queries: Number.parseInt(readFlag(argv, "--queries") ?? "50", 10),
    seed: Number.parseInt(readFlag(argv, "--seed") ?? "7", 10), clients: Number.parseInt(readFlag(argv, "--clients") ?? "5", 10),
    repetitions: Number.parseInt(readFlag(argv, "--repetitions") ?? "5", 10), layout, outPath,
  })
  if (!outPath) console.log(JSON.stringify(res, null, 2))
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) await runCli(process.argv.slice(2))
