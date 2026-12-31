import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import type { G6bQuery } from "../../../bench/vector/g6b-queries"
import {
  BASELINE_TOKENIZER,
  DEFAULT_G6B_CANDIDATES,
  runG6bComparison,
  type G6bTokenizerCandidate,
} from "../../../bench/vector/g6b-runner"
import { createSqliteSearchIndex } from "../../../core/adapters/search-sqlite"
import type { Id } from "../../../core/domain/ids"
import { SHIPPED_FTS_TOKENIZER } from "../../../core/domain/search/tokenizer"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

async function seedPairedTokenizerIndex(dbPath: string): Promise<{
  readonly queries: readonly G6bQuery[]
}> {
  const idx = createSqliteSearchIndex({
    dbPath,
    corpusId: "cor_01J00000000000000000000001",
    generation: 1,
    dims: 4,
    modelFingerprint: "test:4",
    useWorkerThread: false,
  })
  await idx.ensure()
  const docs = []
  const queries: G6bQuery[] = []

  // Create 8 pairs where distractor repeats plain number N (higher BM25 term freq under shipped unicode61_number_symbols)
  // while target contains hyphenated negative -N once.
  // Under shipped tokenchars '%$€£¥()', "-N" splits to "N", so distractor beats target;
  // under tokenchars '%$€£¥()-', "-N" matches target uniquely.
  for (let i = 1; i <= 8; i += 1) {
    const num = 10 + i
    const targetId = `itv_01J0000000000000000000T${String(i).padStart(2, "0")}` as Id<"itv">
    const distractorId = `itv_01J0000000000000000000D${String(i).padStart(2, "0")}` as Id<"itv">
    const label = `AlphaGroup${String(i)}`
    docs.push(
      {
        docId: distractorId,
        workspaceId: "ws_01J00000000000000000000001" as Id<"ws">,
        corpusId: "cor_01J00000000000000000000001",
        documentId: "doc_01J00000000000000000000001" as Id<"doc">,
        documentVersionId: "dv_01J00000000000000000000001" as Id<"dv">,
        itemId: `itm_01J0000000000000000000D${String(i).padStart(2, "0")}` as Id<"itm">,
        kind: "table" as const,
        title: `${label} Summary ${String(num)} ${String(num)}`,
        text: `${label} Summary plain ${String(num)} ${String(num)} ${String(num)}`,
      },
      {
        docId: targetId,
        workspaceId: "ws_01J00000000000000000000001" as Id<"ws">,
        corpusId: "cor_01J00000000000000000000001",
        documentId: "doc_01J00000000000000000000001" as Id<"doc">,
        documentVersionId: "dv_01J00000000000000000000001" as Id<"dv">,
        itemId: `itm_01J0000000000000000000T${String(i).padStart(2, "0")}` as Id<"itm">,
        kind: "table" as const,
        title: `${label} Summary`,
        text: `${label} Summary negative adjustment -${String(num)}`,
      },
    )
    queries.push({
      id: `g6b-${String(i).padStart(4, "0")}`,
      query: `${label} Summary -${String(num)}`,
      expectedItemVersionId: targetId,
      expectedDocumentId: "doc_01J00000000000000000000001",
      figureText: `-${String(num)}`,
      slice: "negative_paren",
    })
  }

  await idx.upsert(docs)
  await idx.close()
  return { queries }
}

describe("bench/vector/g6b-runner", () => {
  it("runs paired comparison per slice and recommends switch only when decideG6b approves", async () => {
    const dir = makeTempDir("exhibit-g6b-win-")
    const indexPath = path.join(dir, "index.db")
    const { queries } = await seedPairedTokenizerIndex(indexPath)

    const candidates: readonly G6bTokenizerCandidate[] = [
      { name: "unicode61_minus", tokenizer: "unicode61 tokenchars '%$€£¥()-'" },
    ]
    const result = runG6bComparison({ indexDbPath: indexPath, queries, candidates })

    expect(BASELINE_TOKENIZER).toEqual(SHIPPED_FTS_TOKENIZER)
    expect(result.totalQueries).toBe(8)
    expect(result.baseline.name).toBe(SHIPPED_FTS_TOKENIZER.name)
    expect(result.baseline.tokenizer).toBe(SHIPPED_FTS_TOKENIZER.tokenizer)
    expect(result.baseline.hits).toBe(0)
    expect(result.candidates).toHaveLength(1)

    const cand = result.candidates[0]
    expect(cand.name).toBe("unicode61_minus")
    expect(cand.hits).toBe(8)
    expect(cand.paired.wins).toBe(8)
    expect(cand.paired.losses).toBe(0)
    expect(cand.paired.ties).toBe(0)
    expect(cand.decision.switchTokenizer).toBe(true)
    expect(cand.decision.regressedSlices).toEqual([])
    expect(cand.slices).toHaveLength(1)
    expect(cand.slices[0].name).toBe("negative_paren")
    expect(cand.slices[0].wins).toBe(8)
    expect(cand.slices[0].losses).toBe(0)
  })

  it("blocks switching when any slice regresses even if overall wins pass adopt()", async () => {
    const dir = makeTempDir("exhibit-g6b-regress-")
    const indexPath = path.join(dir, "index.db")
    const { queries } = await seedPairedTokenizerIndex(indexPath)

    // Add a doc where trailing punctuation on a word breaks under tokenchars '.,()'
    const idx = createSqliteSearchIndex({
      dbPath: indexPath,
      corpusId: "cor_01J00000000000000000000001",
      generation: 1,
      dims: 4,
      modelFingerprint: "test:4",
      useWorkerThread: false,
    })
    await idx.ensure()
    const targetId = "itv_01J0000000000000000000R01" as Id<"itv">
    const otherId = "itv_01J0000000000000000000R02" as Id<"itv">
    await idx.upsert([
      {
        docId: targetId,
        workspaceId: "ws_01J00000000000000000000001",
        corpusId: "cor_01J00000000000000000000001",
        documentId: "doc_01J00000000000000000000001",
        documentVersionId: "dv_01J00000000000000000000001",
        itemId: "itm_01J0000000000000000000R01",
        kind: "table",
        title: "GammaMetric, Report.",
        text: "GammaMetric, Report. growth 4.5%",
      },
      {
        docId: otherId,
        workspaceId: "ws_01J00000000000000000000001",
        corpusId: "cor_01J00000000000000000000001",
        documentId: "doc_01J00000000000000000000001",
        documentVersionId: "dv_01J00000000000000000000001",
        itemId: "itm_01J0000000000000000000R02",
        kind: "table",
        title: "GammaMetric Report",
        text: "GammaMetric Report unrelated other",
      },
    ])
    await idx.close()

    const combinedQueries: readonly G6bQuery[] = [
      ...queries,
      {
        id: "g6b-0009",
        query: "GammaMetric Report 4.5%",
        expectedItemVersionId: targetId,
        expectedDocumentId: "doc_01J00000000000000000000001",
        figureText: "4.5%",
        slice: "percent",
      },
    ]

    const result = runG6bComparison({
      indexDbPath: indexPath,
      queries: combinedQueries,
      candidates: [{ name: "unicode61_punct", tokenizer: "unicode61 tokenchars '.,%$€£¥()-'" }],
    })

    const cand = result.candidates[0]
    expect(cand.paired.wins).toBe(8)
    expect(cand.paired.losses).toBe(1)
    expect(cand.decision.regressedSlices).toEqual(["percent"])
    expect(cand.decision.switchTokenizer).toBe(false)
    expect(result.selectedTokenizer).toBe(SHIPPED_FTS_TOKENIZER.name)
    expect(DEFAULT_G6B_CANDIDATES.length).toBeGreaterThanOrEqual(1)
  })
})
