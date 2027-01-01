import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { IndexDoc, SearchIndex } from "../../../core/application/ports/search-index"
import type { Id } from "../../../core/domain/ids"

const CORPUS_ID = "cor_01J00000000000000000000001"
const WS_ID = "ws_01J00000000000000000000001" as Id<"ws">

const docId = (n: number): Id<"doc"> => `doc_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"doc">
const dvId = (n: number): Id<"dv"> => `dv_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"dv">
const itmId = (n: number): Id<"itm"> => `itm_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"itm">
const itvId = (n: number): Id<"itv"> => `itv_01J0000000000000000000${String(n).padStart(4, "0")}` as Id<"itv">

function unitVec(coords: readonly [number, number, number, number]): Float32Array {
  const [a, b, c, d] = coords
  const norm = Math.hypot(a, b, c, d)
  return new Float32Array([a / norm, b / norm, c / norm, d / norm])
}

function buildDocs(): readonly IndexDoc[] {
  const docs: IndexDoc[] = []
  for (let i = 1; i <= 18; i += 1) {
    docs.push({
      docId: itvId(i),
      workspaceId: WS_ID,
      corpusId: CORPUS_ID,
      documentId: docId(i),
      documentVersionId: dvId(i),
      itemId: itmId(i),
      kind: "table",
      title: `Inflation Inflation Inflation Decoy ${String(i)}`,
      text: `inflation inflation inflation decoy ${String(i)}`,
      vector: unitVec([1, 0.01 * i, 0, 0]),
    })
  }
  const filler = "macroeconomic commentary trade logistics balance ".repeat(6)
  docs.push({
    docId: itvId(99),
    workspaceId: WS_ID,
    corpusId: CORPUS_ID,
    documentId: docId(99),
    documentVersionId: dvId(99),
    itemId: itmId(99),
    kind: "chart",
    title: "Selected Chart",
    text: `${filler} inflation`,
    vector: unitVec([0.7, 0.7, 0, 0]),
  })
  return docs
}

function runSuite(
  name: string,
  create: () => { readonly index: SearchIndex; readonly cleanup: () => Promise<void> },
): void {
  describe(`IndexFilter.documentVersionIds pre-ranking scope (${name})`, () => {
    it("filters text and vector queries by documentVersionIds before ranking, truncation, and totalExact; empty scope returns 0", async () => {
      const { index, cleanup } = create()
      try {
        await index.ensure()
        await index.upsert(buildDocs())

        const unscoped = await index.queryText({ text: "inflation", filter: { workspaceId: WS_ID }, limit: 12 })
        expect(unscoped.totalExact).toBe(19)
        expect(unscoped.candidates.some((c) => c.docId === itvId(99))).toBe(false)

        const scopedText = await index.queryText({
          text: "inflation",
          filter: { workspaceId: WS_ID, documentVersionIds: [dvId(99)] },
          limit: 12,
        })
        expect(scopedText.totalExact).toBe(1)
        expect(scopedText.candidates.map((c) => c.docId)).toEqual([itvId(99)])

        const emptyText = await index.queryText({
          text: "inflation",
          filter: { workspaceId: WS_ID, documentVersionIds: [] },
          limit: 12,
        })
        expect(emptyText.totalExact).toBe(0)
        expect(emptyText.candidates).toEqual([])

        const scopedVec = await index.queryVector({
          vector: unitVec([1, 0, 0, 0]),
          arm: "vector",
          filter: { workspaceId: WS_ID, documentVersionIds: [dvId(99)] },
          limit: 5,
        })
        expect(scopedVec.candidates.map((c) => c.docId)).toEqual([itvId(99)])

        const emptyVec = await index.queryVector({
          vector: unitVec([1, 0, 0, 0]),
          arm: "vector",
          filter: { workspaceId: WS_ID, documentVersionIds: [] },
          limit: 5,
        })
        expect(emptyVec.candidates).toEqual([])
      } finally {
        await cleanup()
      }
    })
  })
}

runSuite("FakeSearchIndex", () => {
  const index = createFakeSearchIndex({ corpusId: CORPUS_ID, generation: 1, dims: 4, modelFingerprint: "fp-v1" })
  return { index, cleanup: async () => { await index.close?.() } }
})

runSuite("SqliteSearchIndex", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-c3-scoped-"))
  const index = createSqliteSearchIndex({
    dbPath: path.join(dir, "index.db"),
    corpusId: CORPUS_ID,
    generation: 1,
    dims: 4,
    modelFingerprint: "fp-v1",
    useWorkerThread: false,
  })
  return {
    index,
    cleanup: async () => {
      await index.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
})
