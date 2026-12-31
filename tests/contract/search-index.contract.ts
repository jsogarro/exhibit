import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../core/adapters/search-fake"
import {
  createSqliteSearchIndex,
  ftsTableNameForWorkspace,
  vecTableNameForGeneration,
} from "../../core/adapters/search-sqlite"
import {
  IndexDimensionError,
  IndexModelFingerprintError,
  IndexOwnershipError,
  type IndexDoc,
  type SearchIndex,
} from "../../core/application/ports/search-index"
import type { Id } from "../../core/domain/ids"

const CORPUS_A = "cor_01J00000000000000000000001"
const CORPUS_B = "cor_01J00000000000000000000002"
const WS_A = "ws_01J00000000000000000000001" as Id<"ws">
const DOC_1 = "doc_01J00000000000000000000001" as Id<"doc">
const DV_1 = "dv_01J00000000000000000000001" as Id<"dv">
const ITM_1 = "itm_01J00000000000000000000001" as Id<"itm">

const makeItv = (n: number): Id<"itv"> => `itv_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"itv">

function makeVec(seed: number, dims = 4): Float32Array {
  const arr = new Float32Array(dims)
  for (let i = 0; i < dims; i += 1) arr[i] = Math.cos(seed * (i + 1)) + 1.1
  const norm = Math.hypot(...arr)
  for (let i = 0; i < dims; i += 1) arr[i] /= norm
  return arr
}

function makeDoc(n: number, overrides: Partial<IndexDoc> = {}): IndexDoc {
  return {
    docId: makeItv(n), workspaceId: WS_A, corpusId: CORPUS_A, documentId: DOC_1, documentVersionId: DV_1, itemId: ITM_1,
    kind: n % 2 === 0 ? "table" : "chart", title: `Quarterly Revenue Metric ${String(n)}`,
    text: `Quarterly Revenue Metric ${String(n)} growth rate steady`, vector: makeVec(n), ...overrides,
  }
}

interface AdapterFactory {
  readonly name: string
  create(opts?: { readonly corpusId?: string; readonly generation?: number; readonly dims?: number; readonly modelFingerprint?: string; readonly sharedDir?: string }): {
    readonly index: SearchIndex
    readonly cleanup: () => Promise<void>
  }
}

async function collectAllPages(fn: (cursor?: string) => Promise<{ readonly ids: readonly Id<"itv">[]; readonly nextCursor: string | null }>): Promise<Id<"itv">[]> {
  const out: Id<"itv">[] = []
  let cursor: string | undefined
  for (let p = 0; p < 20; p += 1) {
    const res = await fn(cursor)
    out.push(...res.ids)
    if (!res.nextCursor) break
    cursor = res.nextCursor
  }
  return out
}

async function verifyIdempotencyAndPagination(index: SearchIndex): Promise<void> {
  await index.ensure()
  const docs = Array.from({ length: 10 }, (_, i) => makeDoc(i + 1, { title: "Identical Tie Title", text: "identical tie token alpha", vector: makeVec(1) }))
  expect((await index.upsert(docs)).written).toBe(10)
  expect((await index.upsert(docs)).written).toBe(10)
  expect((await index.stats()).docs).toBe(10)

  const seenText = await collectAllPages(async (cursor) => {
    const r = await index.queryText({ text: "alpha", filter: { workspaceId: WS_A }, limit: 3, cursor })
    return { ids: r.candidates.map((c) => c.docId), nextCursor: r.nextCursor }
  })
  const fullText = await index.queryText({ text: "alpha", filter: { workspaceId: WS_A }, limit: 10 })
  expect(seenText).toHaveLength(10)
  expect(new Set(seenText).size).toBe(10)
  expect(seenText).toEqual(fullText.candidates.map((c) => c.docId))

  const seenVec = await collectAllPages(async (cursor) => {
    const r = await index.queryVector({ vector: makeVec(1), arm: "vector", filter: { workspaceId: WS_A }, limit: 4, cursor })
    return { ids: r.candidates.map((c) => c.docId), nextCursor: r.nextCursor }
  })
  expect(seenVec).toHaveLength(10)
  expect(new Set(seenVec).size).toBe(10)
  expect(seenVec).toEqual([...seenVec].toSorted((a, b) => a.localeCompare(b)))

  const toDelete = [makeItv(2), makeItv(5), makeItv(9)]
  expect((await index.deleteDocs(toDelete)).deleted).toBe(3)
  expect((await index.stats()).docs).toBe(7)
  const listed = await index.listDocIds(undefined, 20)
  expect(listed.ids).toHaveLength(7)
  for (const id of toDelete) expect(listed.ids).not.toContain(id)
}

async function verifyGuardsAndList(factory: AdapterFactory): Promise<void> {
  const sharedDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-idx-own-"))
  const h1 = factory.create({ sharedDir, corpusId: CORPUS_A, dims: 4, modelFingerprint: "fp-v1" })
  try {
    await h1.index.ensure()
    const docs = Array.from({ length: 7 }, (_, i) => makeDoc(i + 1))
    await h1.index.upsert(docs)
    const collected = await collectAllPages((cursor) => h1.index.listDocIds(cursor, 2))
    expect(collected).toHaveLength(7)
    expect(new Set(collected)).toEqual(new Set(docs.map((d) => d.docId)))

    const cases = [
      { opts: { sharedDir, corpusId: CORPUS_B, dims: 4, modelFingerprint: "fp-v1" }, err: IndexOwnershipError },
      { opts: { sharedDir, corpusId: CORPUS_A, dims: 8, modelFingerprint: "fp-v1" }, err: IndexDimensionError },
      { opts: { sharedDir, corpusId: CORPUS_A, dims: 4, modelFingerprint: "fp-v2" }, err: IndexModelFingerprintError },
    ] as const
    for (const c of cases) {
      const h = factory.create(c.opts)
      try {
        await expect(h.index.ensure()).rejects.toThrow(c.err)
      } finally {
        await h.cleanup()
      }
    }
    expect((await h1.index.stats()).docs).toBe(7)
    await expect(h1.index.upsert([makeDoc(99, { vector: makeVec(1, 8) })])).rejects.toThrow(IndexDimensionError)
  } finally {
    await h1.cleanup()
    rmSync(sharedDir, { recursive: true, force: true })
  }
}

function runSearchIndexContract(factory: AdapterFactory): void {
  describe(`SearchIndex contract (${factory.name})`, () => {
    it("AC-37: upsert is idempotent; deletes remove exactly the listed ids; cursors continue without duplicates or omissions; tie order is deterministic", async () => {
      const h = factory.create()
      try {
        await verifyIdempotencyAndPagination(h.index)
      } finally {
        await h.cleanup()
      }
    })
    it("AC-37: an owner-marker mismatch raises IndexOwnershipError with nothing written; dimension or model-fingerprint mismatch is refused; listDocIds is complete", async () => {
      await verifyGuardsAndList(factory)
    })
  })
}

const fakeBackends = new Map<string, ReturnType<typeof createFakeSearchIndex>>()

runSearchIndexContract({
  name: "FakeSearchIndex",
  create(opts = {}) {
    const key = opts.sharedDir ?? `isolated-${String(Math.random())}`
    const existing = fakeBackends.get(key)
    const index = createFakeSearchIndex({
      corpusId: opts.corpusId ?? CORPUS_A, generation: opts.generation ?? 1, dims: opts.dims ?? 4,
      modelFingerprint: opts.modelFingerprint ?? "fp-v1", sharedState: existing?.sharedState,
      ...(opts.sharedDir ? { namespaceOverride: `shared-${path.basename(opts.sharedDir)}-g${String(opts.generation ?? 1)}` } : {}),
    })
    if (!existing && opts.sharedDir) fakeBackends.set(key, index)
    return { index, cleanup: async () => { await index.close?.() } }
  },
})

runSearchIndexContract({
  name: "SqliteSearchIndex",
  create(opts = {}) {
    const owned = !opts.sharedDir
    const dir = opts.sharedDir ?? mkdtempSync(path.join(os.tmpdir(), "exhibit-sqlidx-"))
    const index = createSqliteSearchIndex({
      dbPath: path.join(dir, "index.db"), corpusId: opts.corpusId ?? CORPUS_A, generation: opts.generation ?? 1,
      dims: opts.dims ?? 4, modelFingerprint: opts.modelFingerprint ?? "fp-v1", useWorkerThread: false,
    })
    return { index, cleanup: async () => { await index.close(); if (owned) rmSync(dir, { recursive: true, force: true }) } }
  },
})

function assertSqliteIndexAgreement(dbPath: string, ftsTable: string, expectedIds: readonly string[]): void {
  const db = new BetterSqlite3(dbPath)
  try {
    db.exec(`INSERT INTO "${ftsTable}"("${ftsTable}", rank) VALUES('integrity-check', 1)`)
    const docIds = (db.prepare("SELECT doc_id FROM search_doc WHERE generation = 1 ORDER BY doc_id").all() as { doc_id: string }[]).map((r) => r.doc_id)
    expect(docIds).toEqual([...expectedIds].toSorted())
  } finally {
    db.close()
  }
}

async function verifyCrashRollback(dbPath: string, ftsTable: string): Promise<void> {
  const base = createSqliteSearchIndex({ dbPath, corpusId: CORPUS_A, generation: 1, dims: 4, modelFingerprint: "fp-v1", useWorkerThread: false })
  await base.ensure()
  await base.upsert([makeDoc(1)])
  await base.close()
  assertSqliteIndexAgreement(dbPath, ftsTable, [makeItv(1)])

  for (const failPoint of ["after_search_doc", "after_fts", "after_vec"] as const) {
    const idx = createSqliteSearchIndex({
      dbPath, corpusId: CORPUS_A, generation: 1, dims: 4, modelFingerprint: "fp-v1", useWorkerThread: false,
      onStatementForTest: (stage) => { if (stage === failPoint) throw new Error(`injected crash at ${failPoint}`) },
    })
    await idx.ensure()
    await expect(idx.upsert([makeDoc(2)])).rejects.toThrow(`injected crash at ${failPoint}`)
    await idx.close()
    assertSqliteIndexAgreement(dbPath, ftsTable, [makeItv(1)])
  }

  const idx2 = createSqliteSearchIndex({ dbPath, corpusId: CORPUS_A, generation: 1, dims: 4, modelFingerprint: "fp-v1", useWorkerThread: false })
  await idx2.ensure()
  await idx2.upsert([makeDoc(2), makeDoc(1, { title: "Updated Title 1", text: "updated text 1" })])
  await idx2.deleteDocs([makeItv(2)])
  expect(await idx2.stats()).toMatchObject({ docs: 1, vectors: 1 })
  await idx2.close()
  assertSqliteIndexAgreement(dbPath, ftsTable, [makeItv(1)])
}

describe("SqliteSearchIndex atomic transaction and FTS5 integrity", () => {
  it("AC-37: one index write updates search_doc, doc_fts and the vector table in one transaction, and a crash at any statement leaves them agreeing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-sqlidx-crash-"))
    try {
      await verifyCrashRollback(path.join(dir, "index.db"), ftsTableNameForWorkspace(CORPUS_A, WS_A, 1))
      expect(vecTableNameForGeneration(1)).toContain("vec_g1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
