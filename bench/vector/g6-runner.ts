import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import type BetterSqlite3 from "better-sqlite3"

import { runSqliteTextQuery } from "../../core/adapters/search-sqlite/ops"
import type { Id } from "../../core/domain/ids"
import { buildFtsFallbackQueries } from "../../core/domain/search/fts-query"
import { normalizeQuery } from "../../core/domain/search/normalize"
import type { WilsonInterval } from "../../core/domain/stats"
import { evaluateG6 } from "./decide"
import { readCliFlag, withReadonlySqliteCopy } from "./ro-sqlite"

export interface R32GoldRef {
  readonly docSha256: string
  readonly page: number
  readonly regionOrdinal: number
  readonly titleFingerprint: string
}

export interface R32GoldQuery {
  readonly id: string
  readonly query: string
  readonly gold_refs: readonly R32GoldRef[]
}

export interface MappedG6Query {
  readonly id: string
  readonly query: string
  readonly expectedItemVersionIds: readonly string[]
  readonly unmapped: boolean
  readonly matchMethods: readonly string[]
}

export interface G6QueryOutcome {
  readonly id: string
  readonly query: string
  readonly expectedItemVersionIds: readonly string[]
  readonly top1DocId: string | null
  readonly rank: number | null
  readonly hitAt1: boolean
  readonly hitAt5: boolean
  readonly matchedVia: "AND" | "AND_EXPANDED" | "OR" | "NONE"
  readonly unmapped: boolean
}

export interface G6EvalResult {
  readonly schemaVersion: "cs.bench.g6/1"
  readonly hits: number
  readonly total: number
  readonly hitAt1: number
  readonly hitAt5: number
  readonly wilsonInterval: WilsonInterval
  readonly passed: boolean
  readonly detail: string
  readonly unmappedCount: number
  readonly perQuery: readonly G6QueryOutcome[]
}

export interface RunG6EvalOptions {
  readonly indexDbPath: string
  readonly queries: readonly MappedG6Query[]
  readonly workspaceId?: string
  readonly generation?: number
  readonly aliases?: Readonly<Record<string, string>>
  readonly topK?: number
}

interface CatalogPageItem {
  readonly id: string
  readonly ordinal: number
  readonly title: string
}

export function normalizeTitleFingerprint(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

function titleTokenOverlap(a: string, b: string): number {
  const ta = new Set(a.split(" ").filter((t) => t.length > 0))
  const tb = new Set(b.split(" ").filter((t) => t.length > 0))
  if (ta.size === 0 || tb.size === 0) return 0
  let shared = 0
  for (const t of ta) if (tb.has(t)) shared += 1
  return shared / Math.min(ta.size, tb.size)
}

function matchSingleGoldRef(
  items: readonly CatalogPageItem[],
  ref: R32GoldRef,
): { readonly id: string; readonly method: string } | null {
  if (items.length === 0) return null
  const exactTitle = items.find((it) => normalizeTitleFingerprint(it.title) === ref.titleFingerprint)
  const byOrd = items.find((it) => it.ordinal === ref.regionOrdinal)
  if (byOrd && normalizeTitleFingerprint(byOrd.title) === ref.titleFingerprint) {
    return { id: byOrd.id, method: "ordinal+exact_title" }
  }
  if (exactTitle) return { id: exactTitle.id, method: "exact_title" }
  if (byOrd) {
    const overlap = titleTokenOverlap(normalizeTitleFingerprint(byOrd.title), ref.titleFingerprint)
    return { id: byOrd.id, method: overlap >= 0.5 ? "ordinal+title_overlap" : "ordinal" }
  }
  const best = items
    .map((it) => ({ id: it.id, score: titleTokenOverlap(normalizeTitleFingerprint(it.title), ref.titleFingerprint) }))
    .toSorted((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0]
  return best.score >= 0.5 ? { id: best.id, method: "title_overlap" } : null
}

export function mapGoldQueriesToCatalog(
  catalogDbPath: string,
  queries: readonly R32GoldQuery[],
): readonly MappedG6Query[] {
  return withReadonlySqliteCopy(catalogDbPath, (db) => {
    const pageStmt = db.prepare(
      `SELECT iv.id, iv.ordinal, iv.title
       FROM item_version iv
       JOIN document_version dv ON dv.workspace_id = iv.workspace_id AND dv.id = iv.document_version_id
       JOIN document d ON d.workspace_id = dv.workspace_id AND d.id = dv.document_id AND d.published_version_id = dv.id
       WHERE iv.status = 'live' AND d.deleted_at IS NULL AND dv.pdf_sha256 = ? AND iv.page_no = ?
       ORDER BY iv.ordinal ASC`,
    )
    return queries.map((q) => {
      const ids: string[] = []
      const methods: string[] = []
      for (const ref of q.gold_refs) {
        const items = pageStmt.all(ref.docSha256, ref.page) as CatalogPageItem[]
        const matched = matchSingleGoldRef(items, ref)
        if (matched && !ids.includes(matched.id)) {
          ids.push(matched.id)
          methods.push(matched.method)
        }
      }
      return { id: q.id, query: q.query, expectedItemVersionIds: ids, unmapped: q.gold_refs.length > 0 && ids.length === 0, matchMethods: methods }
    })
  })
}

function appendUnseenDocIds(target: string[], seen: Set<string>, candidates: readonly { readonly docId: string }[]): void {
  for (const c of candidates) {
    if (!seen.has(c.docId)) {
      seen.add(c.docId)
      target.push(c.docId)
    }
  }
}

type MatchedVia = "AND" | "AND_EXPANDED" | "OR" | "NONE"

function mergeCandidates(
  target: string[],
  seen: Set<string>,
  opts: { readonly candidates: readonly { readonly docId: string }[]; readonly currentVia: MatchedVia; readonly nextVia: "AND_EXPANDED" | "OR" },
): MatchedVia {
  appendUnseenDocIds(target, seen, opts.candidates)
  return opts.currentVia === "NONE" && target.length > 0 ? opts.nextVia : opts.currentVia
}

function queryKeywordTopK(
  db: BetterSqlite3.Database,
  params: {
    readonly generation: number
    readonly workspaceId: Id<"ws">
    readonly queryText: string
    readonly aliases?: Readonly<Record<string, string>>
    readonly topK: number
  },
): { readonly docIds: readonly string[]; readonly matchedVia: MatchedVia } {
  const norm = normalizeQuery(params.queryText, params.aliases)
  const queries = buildFtsFallbackQueries(norm.normalized)
  if (!queries.primary) return { docIds: [], matchedVia: "NONE" }
  const filter = { workspaceId: params.workspaceId }

  const andRes = runSqliteTextQuery(db, params.generation, { text: norm.normalized, operator: "AND", filter, limit: params.topK })
  const combined: string[] = andRes.candidates.map((c) => c.docId)
  const seen = new Set(combined)
  let matchedVia: MatchedVia = combined.length > 0 ? "AND" : "NONE"

  if (norm.expanded !== norm.normalized && combined.length < params.topK) {
    const expRes = runSqliteTextQuery(db, params.generation, { text: norm.expanded, operator: "AND", filter, limit: params.topK })
    matchedVia = mergeCandidates(combined, seen, { candidates: expRes.candidates, currentVia: matchedVia, nextVia: "AND_EXPANDED" })
  }

  if (queries.fallback && combined.length < params.topK) {
    const orRes = runSqliteTextQuery(db, params.generation, { text: norm.normalized, operator: "OR", filter, limit: params.topK })
    matchedVia = mergeCandidates(combined, seen, { candidates: orRes.candidates, currentVia: matchedVia, nextVia: "OR" })
  }

  return { docIds: combined.slice(0, params.topK), matchedVia }
}

function evaluateSingleQuery(
  db: BetterSqlite3.Database,
  ctx: { readonly generation: number; readonly workspaceId: Id<"ws">; readonly aliases?: Readonly<Record<string, string>>; readonly topK: number },
  q: MappedG6Query,
): G6QueryOutcome {
  const { docIds, matchedVia } = queryKeywordTopK(db, { ...ctx, queryText: q.query })
  const expectedSet = new Set(q.expectedItemVersionIds)
  const rankIdx = docIds.findIndex((id) => expectedSet.has(id))
  const rank = rankIdx >= 0 ? rankIdx + 1 : null
  return {
    id: q.id, query: q.query, expectedItemVersionIds: q.expectedItemVersionIds,
    top1DocId: docIds[0] ?? null, rank, hitAt1: rank === 1, hitAt5: rank !== null && rank <= 5,
    matchedVia, unmapped: q.unmapped,
  }
}

export function runG6Eval(options: RunG6EvalOptions): G6EvalResult {
  const topK = options.topK ?? 20
  return withReadonlySqliteCopy(options.indexDbPath, (db) => {
    const reg = db
      .prepare("SELECT generation, workspace_id FROM search_fts_registry ORDER BY generation DESC LIMIT 1")
      .get() as { readonly generation: number; readonly workspace_id: string } | undefined
    const generation = options.generation ?? reg?.generation ?? 1
    const workspaceId = (options.workspaceId ?? reg?.workspace_id) as Id<"ws"> | undefined
    if (!workspaceId) throw new Error("No workspace found in search_fts_registry")

    const perQuery = options.queries.map((q) => evaluateSingleQuery(db, { generation, workspaceId, aliases: options.aliases, topK }, q))
    const hits = perQuery.filter((r) => r.hitAt1).length
    const hitsAt5 = perQuery.filter((r) => r.hitAt5).length
    const unmappedCount = perQuery.filter((r) => r.unmapped).length
    const total = options.queries.length
    const g6 = evaluateG6({ hits, total })
    return {
      schemaVersion: "cs.bench.g6/1", hits, total, hitAt1: g6.hitAt1, hitAt5: total > 0 ? hitsAt5 / total : 0,
      wilsonInterval: g6.wilsonInterval, passed: g6.passed, detail: g6.detail, unmappedCount, perQuery,
    }
  })
}

function loadLegacyTagFilter(legacyPath: string | undefined, tag: string): ReadonlySet<string> | null {
  if (!legacyPath) return null
  const rows = JSON.parse(readFileSync(path.resolve(legacyPath), "utf8")) as readonly { readonly id: string; readonly tag?: string }[]
  return new Set(rows.filter((r) => r.tag === tag).map((r) => r.id))
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const argv = process.argv.slice(2)
  const dataRoot = readCliFlag(argv, "--data-root")
  const goldPath = readCliFlag(argv, "--gold-r32")
  if (!dataRoot || !goldPath) {
    console.error("Usage: tsx bench/vector/g6-runner.ts --data-root <dir> --gold-r32 <file> [--legacy-queries <file>] [--tag number] [--aliases <file>] [--out <file>]")
    process.exit(1)
  }
  const allGold = JSON.parse(readFileSync(path.resolve(goldPath), "utf8")) as readonly R32GoldQuery[]
  const allowedIds = loadLegacyTagFilter(readCliFlag(argv, "--legacy-queries"), readCliFlag(argv, "--tag") ?? "number")
  const aliasesPath = readCliFlag(argv, "--aliases") ?? "config/aliases.json"
  const aliases = existsSync(path.resolve(aliasesPath))
    ? (JSON.parse(readFileSync(path.resolve(aliasesPath), "utf8")) as { readonly aliases: Record<string, string> }).aliases
    : undefined
  const mapped = mapGoldQueriesToCatalog(path.join(path.resolve(dataRoot), "catalog.db"), allowedIds ? allGold.filter((q) => allowedIds.has(q.id)) : allGold)
  const text = `${JSON.stringify(runG6Eval({ indexDbPath: path.join(path.resolve(dataRoot), "index", "index.db"), queries: mapped, aliases }), null, 2)}\n`
  const outPath = readCliFlag(argv, "--out")
  if (outPath) {
    mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true })
    writeFileSync(path.resolve(outPath), text, "utf8")
  } else {
    process.stdout.write(text)
  }
}
