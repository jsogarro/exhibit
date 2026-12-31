import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createFakeSearchIndex } from "../../../core/adapters/search-fake"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { IndexDoc, SearchIndex } from "../../../core/application/ports/search-index"
import type { Id } from "../../../core/domain/ids"

const CORPUS = "cor_01J00000000000000000000001"
const WS_A = "ws_01J00000000000000000000001" as Id<"ws">
const WS_B = "ws_01J00000000000000000000002" as Id<"ws">
const DOC_A = "doc_01J00000000000000000000001" as Id<"doc">
const DOC_B = "doc_01J00000000000000000000002" as Id<"doc">
const DV_A = "dv_01J00000000000000000000001" as Id<"dv">
const DV_B = "dv_01J00000000000000000000002" as Id<"dv">
const ITM_A = "itm_01J00000000000000000000001" as Id<"itm">
const ITM_B = "itm_01J00000000000000000000002" as Id<"itm">

function makeId(prefix: string, n: number): Id<"itv"> {
  return `itv_01J${prefix}${String(n).padStart(20, "0")}` as Id<"itv">
}

function unitVec(v: readonly number[]): Float32Array {
  const norm = Math.hypot(...v)
  return new Float32Array(v.map((x) => x / norm))
}

function buildAdapters(): readonly {
  readonly name: string
  readonly create: () => { readonly index: SearchIndex; readonly cleanup: () => Promise<void> }
}[] {
  return [
    {
      name: "FakeSearchIndex",
      create() {
        const index = createFakeSearchIndex({
          corpusId: CORPUS,
          generation: 1,
          dims: 4,
          modelFingerprint: "fp-v1",
        })
        return { index, cleanup: async () => index.close?.() }
      },
    },
    {
      name: "SqliteSearchIndex",
      create() {
        const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-tenancy-"))
        const index = createSqliteSearchIndex({
          dbPath: path.join(dir, "index.db"),
          corpusId: CORPUS,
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
      },
    },
  ]
}

describe("search tenancy isolation", () => {
  it("AC-38: with 1,000 matching items in workspace B and 1 in A, A's search returns that item at rank 1 with hasMore false", async () => {
    for (const adapter of buildAdapters()) {
      const h = adapter.create()
      try {
        await h.index.ensure()
        const bDocs: IndexDoc[] = Array.from({ length: 1_000 }, (_, i) => ({
          docId: makeId("B00", i + 1),
          workspaceId: WS_B,
          corpusId: CORPUS,
          documentId: DOC_B,
          documentVersionId: DV_B,
          itemId: ITM_B,
          kind: "chart",
          title: `Needle liquidity stress test ${String(i)}`,
          text: `needle liquidity stress test sovereign yield ${String(i)}`,
          vector: unitVec([1, 0.01, 0, 0]),
        }))
        const aDoc: IndexDoc = {
          docId: makeId("A00", 1),
          workspaceId: WS_A,
          corpusId: CORPUS,
          documentId: DOC_A,
          documentVersionId: DV_A,
          itemId: ITM_A,
          kind: "chart",
          title: "Needle liquidity stress test A",
          text: "needle liquidity stress test sovereign yield A",
          vector: unitVec([1, 0, 0, 0]),
        }
        await h.index.upsert(bDocs)
        await h.index.upsert([aDoc])

        const kw = await h.index.queryText({
          text: "needle liquidity",
          filter: { workspaceId: WS_A },
          limit: 10,
        })
        expect(kw.candidates.map((c) => c.docId), adapter.name).toEqual([aDoc.docId])
        expect(kw.nextCursor, adapter.name).toBeNull()

        const vec = await h.index.queryVector({
          vector: unitVec([1, 0, 0, 0]),
          arm: "vector",
          filter: { workspaceId: WS_A },
          limit: 10,
        })
        expect(vec.candidates.map((c) => c.docId), adapter.name).toEqual([aDoc.docId])
        expect(vec.nextCursor, adapter.name).toBeNull()
      } finally {
        await h.cleanup()
      }
    }
  })

  it("AC-38: 200 random queries across two seeded workspaces return zero cross-workspace hits", async () => {
    const terms = ["alpha", "beta", "gamma", "delta", "revenue", "capital", "yield", "credit"]
    const seedTwoWorkspaces = (): { docs: IndexDoc[]; aIds: Set<string>; bIds: Set<string> } => {
      const aIds = new Set<string>()
      const bIds = new Set<string>()
      const docs: IndexDoc[] = []
      for (let i = 0; i < 40; i += 1) {
        const idA = makeId("A10", i)
        const idB = makeId("B10", i)
        aIds.add(idA)
        bIds.add(idB)
        const w1 = terms[i % terms.length]
        const w2 = terms[(i + 3) % terms.length]
        const vec = unitVec([1 + (i % 5), 1, 0.5, 0.2])
        docs.push(
          { docId: idA, workspaceId: WS_A, corpusId: CORPUS, documentId: DOC_A, documentVersionId: DV_A, itemId: ITM_A, kind: "chart", title: `${w1} ${w2} A`, text: `${w1} ${w2} shared token A`, vector: vec },
          { docId: idB, workspaceId: WS_B, corpusId: CORPUS, documentId: DOC_B, documentVersionId: DV_B, itemId: ITM_B, kind: "table", title: `${w1} ${w2} B`, text: `${w1} ${w2} shared token B`, vector: vec },
        )
      }
      return { docs, aIds, bIds }
    }

    const assertNoLeaks = async (params: { readonly adapterName: string; readonly index: SearchIndex; readonly aIds: ReadonlySet<string>; readonly bIds: ReadonlySet<string> }) => {
      let seed = 1337
      const nextInt = (max: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return seed % max
      }
      for (let q = 0; q < 200; q += 1) {
        const targetWs = q % 2 === 0 ? WS_A : WS_B
        const allowed = targetWs === WS_A ? params.aIds : params.bIds
        const kw = await params.index.queryText({ text: terms[nextInt(terms.length)], filter: { workspaceId: targetWs }, limit: 15 })
        expect(kw.candidates.every((c) => allowed.has(c.docId)), `${params.adapterName} kw leak on query ${String(q)}`).toBe(true)
        const vec = await params.index.queryVector({ vector: unitVec([1 + nextInt(5), 1, 0.5, 0.2]), arm: "vector", filter: { workspaceId: targetWs }, limit: 15 })
        expect(vec.candidates.every((c) => allowed.has(c.docId)), `${params.adapterName} vec leak on query ${String(q)}`).toBe(true)
      }
    }

    const seeded = seedTwoWorkspaces()
    for (const adapter of buildAdapters()) {
      const h = adapter.create()
      try {
        await h.index.ensure()
        await h.index.upsert(seeded.docs)
        await assertNoLeaks({ adapterName: adapter.name, index: h.index, aIds: seeded.aIds, bIds: seeded.bIds })
      } finally {
        await h.cleanup()
      }
    }
  })

  it("AC-38: the keyword arm alone returns identical BM25 scores for A with and without B's content", async () => {
    for (const adapter of buildAdapters()) {
      const h1 = adapter.create()
      const h2 = adapter.create()
      try {
        await h1.index.ensure()
        await h2.index.ensure()
        const aDocs: IndexDoc[] = [
          {
            docId: makeId("A20", 1),
            workspaceId: WS_A,
            corpusId: CORPUS,
            documentId: DOC_A,
            documentVersionId: DV_A,
            itemId: ITM_A,
            kind: "chart",
            title: "Core Inflation Outlook",
            text: "Core inflation outlook central bank monetary policy",
          },
          {
            docId: makeId("A20", 2),
            workspaceId: WS_A,
            corpusId: CORPUS,
            documentId: DOC_A,
            documentVersionId: DV_A,
            itemId: ITM_A,
            kind: "table",
            title: "Headline Inflation",
            text: "Headline inflation rate quarterly summary",
          },
        ]
        const bDocs: IndexDoc[] = Array.from({ length: 50 }, (_, i) => ({
          docId: makeId("B20", i + 1),
          workspaceId: WS_B,
          corpusId: CORPUS,
          documentId: DOC_B,
          documentVersionId: DV_B,
          itemId: ITM_B,
          kind: "chart",
          title: `Inflation Noise ${String(i)}`,
          text: `inflation inflation inflation central bank ${String(i)}`,
        }))

        await h1.index.upsert(aDocs)
        await h2.index.upsert(aDocs)
        await h2.index.upsert(bDocs)

        const resWithoutB = await h1.index.queryText({
          text: "inflation",
          filter: { workspaceId: WS_A },
          limit: 10,
        })
        const resWithB = await h2.index.queryText({
          text: "inflation",
          filter: { workspaceId: WS_A },
          limit: 10,
        })
        expect(resWithB.candidates, adapter.name).toEqual(resWithoutB.candidates)
      } finally {
        await h1.cleanup()
        await h2.cleanup()
      }
    }
  })
})
