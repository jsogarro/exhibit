import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import BetterSqlite3 from "better-sqlite3"

import { FTS_BM25_WEIGHTS_V2 } from "../../core/domain/search/field-recipe"
import { buildFtsFallbackQueries } from "../../core/domain/search/fts-query"
import {
  formatFts5TokenizeClause,
  LEGACY_FTS_TOKENIZER,
  SHIPPED_FTS_TOKENIZER,
  type FtsTokenizerSpec,
} from "../../core/domain/search/tokenizer"
import { decideG6b, type G6bDecision, type G6bSliceOutcome } from "./decide"
import type { G6bQuery } from "./g6b-queries"
import { readCliFlag, withReadonlySqliteCopy } from "./ro-sqlite"

export type G6bTokenizerCandidate = FtsTokenizerSpec

export const BASELINE_TOKENIZER: G6bTokenizerCandidate = SHIPPED_FTS_TOKENIZER

export const DEFAULT_G6B_CANDIDATES: readonly G6bTokenizerCandidate[] = [
  LEGACY_FTS_TOKENIZER,
  { name: "unicode61_number_compact", tokenizer: "unicode61 tokenchars '.,%$()'" },
  { name: "unicode61_number_full", tokenizer: "unicode61 tokenchars '.,%$€£¥()-'" },
]

export interface G6bSliceDetail extends G6bSliceOutcome {
  readonly total: number
  readonly ties: number
  readonly baselineHits: number
  readonly candidateHits: number
  readonly baselineHitAt1: number
  readonly candidateHitAt1: number
}

export interface G6bCandidateResult {
  readonly name: string
  readonly tokenizer: string
  readonly hits: number
  readonly total: number
  readonly hitAt1: number
  readonly paired: { readonly wins: number; readonly losses: number; readonly ties: number }
  readonly slices: readonly G6bSliceDetail[]
  readonly decision: G6bDecision
}

export interface G6bComparisonResult {
  readonly schemaVersion: "cs.bench.g6b/1"
  readonly totalQueries: number
  readonly baseline: { readonly name: string; readonly tokenizer: string; readonly hits: number; readonly total: number; readonly hitAt1: number }
  readonly candidates: readonly G6bCandidateResult[]
  readonly selectedTokenizer: string
  readonly switchRecommended: boolean
}

export interface RunG6bComparisonOptions {
  readonly indexDbPath: string
  readonly queries: readonly G6bQuery[]
  readonly candidates?: readonly G6bTokenizerCandidate[]
  readonly generation?: number
}

interface IndexedDocRow {
  readonly doc_id: string
  readonly title: string
  readonly caption: string
  readonly series_names: string
  readonly axis_labels: string
  readonly headers: string
  readonly cells: string
  readonly summary: string
  readonly page_context: string
  readonly doc_metadata: string
  readonly text: string
}

interface SliceAccumulator {
  total: number
  wins: number
  losses: number
  ties: number
  baselineHits: number
  candidateHits: number
}

function readIndexDocs(indexDbPath: string, generation?: number): readonly IndexedDocRow[] {
  return withReadonlySqliteCopy(indexDbPath, (db) => {
    const gen =
      generation ??
      (db.prepare("SELECT MAX(generation) AS gen FROM search_doc").get() as { readonly gen: number | null }).gen ??
      1
    const cols = db.pragma("table_info(search_doc)") as { readonly name: string }[]
    const docMetaExpr = cols.some((c) => c.name === "doc_metadata") ? "doc_metadata" : "'' AS doc_metadata"
    return db
      .prepare(
        `SELECT doc_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, ${docMetaExpr}, text
         FROM search_doc WHERE generation = ? ORDER BY seq_id ASC`,
      )
      .all(gen) as IndexedDocRow[]
  })
}

function insertDocsIntoFts(db: BetterSqlite3.Database, docs: readonly IndexedDocRow[]): void {
  const insDoc = db.prepare(
    `INSERT INTO docs (doc_id, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insFts = db.prepare(
    `INSERT INTO docs_fts (rowid, title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  db.transaction((rows: readonly IndexedDocRow[]) => {
    for (const r of rows) {
      const info = insDoc.run(r.doc_id, r.title, r.caption, r.series_names, r.axis_labels, r.headers, r.cells, r.summary, r.page_context, r.doc_metadata, r.text)
      insFts.run(info.lastInsertRowid, r.title, r.caption, r.series_names, r.axis_labels, r.headers, r.cells, r.summary, r.page_context, r.doc_metadata, r.text)
    }
  })(docs)
}

function buildTokenizerDb(docs: readonly IndexedDocRow[], tokenizer: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(":memory:")
  const tokenizeClause = formatFts5TokenizeClause(tokenizer)
  db.exec(`
    CREATE TABLE docs (
      seq_id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, title TEXT NOT NULL,
      caption TEXT NOT NULL, series_names TEXT NOT NULL, axis_labels TEXT NOT NULL, headers TEXT NOT NULL,
      cells TEXT NOT NULL, summary TEXT NOT NULL, page_context TEXT NOT NULL, doc_metadata TEXT NOT NULL, text TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE docs_fts USING fts5(
      title, caption, series_names, axis_labels, headers, cells, summary, page_context, doc_metadata, text,
      content='docs', content_rowid='seq_id', ${tokenizeClause}
    );
  `)
  insertDocsIntoFts(db, docs)
  return db
}

function evaluateTokenizerHits(
  docs: readonly IndexedDocRow[],
  queries: readonly G6bQuery[],
  tokenizer: string,
): readonly boolean[] {
  const db = buildTokenizerDb(docs, tokenizer)
  try {
    const bm25Weights = FTS_BM25_WEIGHTS_V2.join(", ")
    const top1Stmt = db.prepare(
      `SELECT d.doc_id FROM docs_fts f JOIN docs d ON d.seq_id = f.rowid
       WHERE docs_fts MATCH ?
       ORDER BY -bm25(docs_fts, ${bm25Weights}) DESC, d.doc_id ASC
       LIMIT 1`,
    )
    return queries.map((q) => {
      const { primary, fallback } = buildFtsFallbackQueries(q.query)
      if (!primary) return false
      const first = top1Stmt.get(primary) as { readonly doc_id: string } | undefined
      if (first) return first.doc_id === q.expectedItemVersionId
      if (!fallback) return false
      const second = top1Stmt.get(fallback) as { readonly doc_id: string } | undefined
      return second?.doc_id === q.expectedItemVersionId
    })
  } finally {
    db.close()
  }
}

function getOrInitSlice(sliceMap: Map<string, SliceAccumulator>, slice: string): SliceAccumulator {
  let entry = sliceMap.get(slice)
  if (!entry) {
    entry = { total: 0, wins: 0, losses: 0, ties: 0, baselineHits: 0, candidateHits: 0 }
    sliceMap.set(slice, entry)
  }
  return entry
}

function toSliceDetails(sliceMap: Map<string, SliceAccumulator>): G6bSliceDetail[] {
  return [...sliceMap.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, s]) => ({
      name, total: s.total, wins: s.wins, losses: s.losses, ties: s.ties,
      baselineHits: s.baselineHits, candidateHits: s.candidateHits,
      baselineHitAt1: s.total > 0 ? s.baselineHits / s.total : 0,
      candidateHitAt1: s.total > 0 ? s.candidateHits / s.total : 0,
    }))
}

function scoreCandidate(params: {
  readonly candidate: G6bTokenizerCandidate
  readonly queries: readonly G6bQuery[]
  readonly baselineHits: readonly boolean[]
  readonly candidateHits: readonly boolean[]
}): G6bCandidateResult {
  let wins = 0
  let losses = 0
  let ties = 0
  let totalCandHits = 0
  const sliceMap = new Map<string, SliceAccumulator>()

  for (let i = 0; i < params.queries.length; i += 1) {
    const entry = getOrInitSlice(sliceMap, params.queries[i].slice)
    const baseHit = params.baselineHits[i] ? 1 : 0
    const candHit = params.candidateHits[i] ? 1 : 0
    entry.total += 1
    entry.baselineHits += baseHit
    entry.candidateHits += candHit
    totalCandHits += candHit

    if (candHit > baseHit) {
      wins += 1
      entry.wins += 1
    } else if (candHit < baseHit) {
      losses += 1
      entry.losses += 1
    } else {
      ties += 1
      entry.ties += 1
    }
  }

  const slices = toSliceDetails(sliceMap)
  const decision = decideG6b({ wins, losses, ties, slices })
  return {
    name: params.candidate.name, tokenizer: params.candidate.tokenizer,
    hits: totalCandHits, total: params.queries.length,
    hitAt1: params.queries.length > 0 ? totalCandHits / params.queries.length : 0,
    paired: { wins, losses, ties }, slices, decision,
  }
}

export function runG6bComparison(options: RunG6bComparisonOptions): G6bComparisonResult {
  const candidates = options.candidates ?? DEFAULT_G6B_CANDIDATES
  const docs = readIndexDocs(options.indexDbPath, options.generation)
  const baselineHits = evaluateTokenizerHits(docs, options.queries, BASELINE_TOKENIZER.tokenizer)
  const baselineHitCount = baselineHits.filter(Boolean).length

  const candidateResults = candidates.map((cand) => {
    const candHits = evaluateTokenizerHits(docs, options.queries, cand.tokenizer)
    return scoreCandidate({ candidate: cand, queries: options.queries, baselineHits, candidateHits: candHits })
  })

  const winning = candidateResults
    .filter((c) => c.decision.switchTokenizer)
    .toSorted((a, b) => (b.paired.wins - b.paired.losses) - (a.paired.wins - a.paired.losses) || a.name.localeCompare(b.name))
    .at(0)

  return {
    schemaVersion: "cs.bench.g6b/1", totalQueries: options.queries.length,
    baseline: {
      name: BASELINE_TOKENIZER.name, tokenizer: BASELINE_TOKENIZER.tokenizer,
      hits: baselineHitCount, total: options.queries.length,
      hitAt1: options.queries.length > 0 ? baselineHitCount / options.queries.length : 0,
    },
    candidates: candidateResults,
    selectedTokenizer: winning ? winning.name : BASELINE_TOKENIZER.name,
    switchRecommended: winning !== undefined,
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const argv = process.argv.slice(2)
  const dataRoot = readCliFlag(argv, "--data-root")
  const queriesPath = readCliFlag(argv, "--queries")
  if (!dataRoot || !queriesPath) {
    console.error("Usage: tsx bench/vector/g6b-runner.ts --data-root <dir> --queries <file> [--out <file>]")
    process.exit(1)
  }
  const payload = JSON.parse(readFileSync(path.resolve(queriesPath), "utf8")) as { readonly queries: readonly G6bQuery[] }
  const text = `${JSON.stringify(runG6bComparison({ indexDbPath: path.join(path.resolve(dataRoot), "index", "index.db"), queries: payload.queries }), null, 2)}\n`
  const outPath = readCliFlag(argv, "--out")
  if (outPath) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
    writeFileSync(path.resolve(outPath), text, "utf8")
  } else {
    process.stdout.write(text)
  }
}
