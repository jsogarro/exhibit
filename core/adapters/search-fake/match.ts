import type {
  Candidate,
  IndexDoc,
  IndexFilter,
  MatchedField,
  PageSpanCandidate,
  PageSpanDoc,
  PageSpanFilter,
} from "../../application/ports/search-index"
import type { Id } from "../../domain/ids"
import { tokenizeFtsInput } from "../../domain/search/fts-query"

export function tokenizeLower(text: string): string[] {
  return tokenizeFtsInput(text)
    .flatMap((t) => t.toLowerCase().split(/[^a-z0-9]+/))
    .filter((t) => t.length > 0)
}

function matchesIdList<T extends string>(allowed: readonly T[] | undefined, value: T | undefined): boolean {
  if (!allowed || allowed.length === 0) return true
  return value !== undefined && allowed.includes(value)
}

function matchesPeriod(docPeriod: string | undefined, range: IndexFilter["editionPeriod"]): boolean {
  if (!range) return true
  if (!docPeriod) return range.includeUndated === true
  if (range.from && docPeriod < range.from) return false
  if (range.to && docPeriod > range.to) return false
  return true
}

function matchesStrictIdList<T extends string>(allowed: readonly T[] | undefined, value: T | undefined): boolean {
  if (allowed === undefined) return true
  if (allowed.length === 0) return false
  return value !== undefined && allowed.includes(value)
}

export function matchesFilter(doc: IndexDoc, filter: IndexFilter): boolean {
  return (
    doc.workspaceId === filter.workspaceId &&
    matchesIdList(filter.kinds, doc.kind) &&
    matchesIdList(filter.documentIds, doc.documentId) &&
    matchesStrictIdList(filter.documentVersionIds, doc.documentVersionId) &&
    matchesIdList(filter.seriesIds, doc.seriesId) &&
    matchesIdList(filter.publisherIds, doc.publisherId) &&
    matchesPeriod(doc.editionPeriod, filter.editionPeriod)
  )
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom === 0 ? 0 : dot / denom
}

export function detectMatchedFields(doc: IndexDoc, qTokens: readonly string[]): readonly MatchedField[] {
  const fields: MatchedField[] = []
  const check = (value: string | undefined, field: MatchedField): void => {
    if (!value) return
    const lower = value.toLowerCase()
    if (qTokens.some((t) => lower.includes(t))) fields.push(field)
  }
  check(doc.title, "title")
  check(doc.caption, "caption")
  check(doc.cells, "cells")
  check(doc.seriesNames, "series")
  check(doc.pageContext, "pageContext")
  return fields
}

function indexWorkspaceTokens(
  wsDocs: readonly IndexDoc[],
  queryTokens: readonly string[],
): { readonly tokenLists: Map<Id<"itv">, string[]>; readonly avgdl: number; readonly df: Map<string, number> } {
  const tokenLists = new Map<Id<"itv">, string[]>()
  const df = new Map<string, number>()
  let totalLen = 0
  for (const doc of wsDocs) {
    const combined = `${doc.title} ${doc.caption ?? ""} ${doc.seriesNames ?? ""} ${doc.headers ?? ""} ${doc.cells ?? ""} ${doc.docMetadata ?? ""} ${doc.text}`
    const toks = tokenizeLower(combined)
    tokenLists.set(doc.docId, toks)
    totalLen += toks.length
    const uniq = new Set(toks)
    for (const qt of queryTokens) {
      if (uniq.has(qt)) df.set(qt, (df.get(qt) ?? 0) + 1)
    }
  }
  return { tokenLists, avgdl: wsDocs.length > 0 ? totalLen / wsDocs.length : 1, df }
}

function scoreSingleDocBm25(params: {
  readonly toks: readonly string[]
  readonly queryTokens: readonly string[]
  readonly operator: "AND" | "OR"
  readonly corpusSize: number
  readonly avgdl: number
  readonly df: ReadonlyMap<string, number>
}): number | null {
  const tf = new Map<string, number>()
  for (const t of params.toks) tf.set(t, (tf.get(t) ?? 0) + 1)
  const matched = params.queryTokens.filter((qt) => (tf.get(qt) ?? 0) > 0).length
  if (params.operator === "AND" && matched < params.queryTokens.length) return null
  if (params.operator === "OR" && matched === 0) return null

  const k1 = 1.2
  const b = 0.75
  let score = 0
  for (const qt of params.queryTokens) {
    const f = tf.get(qt) ?? 0
    if (f === 0) continue
    const docFreq = params.df.get(qt) ?? 0
    const idf = Math.log(1 + (params.corpusSize - docFreq + 0.5) / (docFreq + 0.5))
    score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * params.toks.length) / params.avgdl)))
  }
  return Math.round(score * 1e9) / 1e9
}

export function computeBm25ForWorkspace(
  wsDocs: readonly IndexDoc[],
  queryTokens: readonly string[],
  operator: "AND" | "OR",
): Map<Id<"itv">, number> {
  const { tokenLists, avgdl, df } = indexWorkspaceTokens(wsDocs, queryTokens)
  const scores = new Map<Id<"itv">, number>()
  for (const doc of wsDocs) {
    const score = scoreSingleDocBm25({
      toks: tokenLists.get(doc.docId) ?? [],
      queryTokens,
      operator,
      corpusSize: wsDocs.length,
      avgdl,
      df,
    })
    if (score !== null) scores.set(doc.docId, score)
  }
  return scores
}

export function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  const parsed = Number(cursor)
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function runFakeTextQuery(
  docs: readonly IndexDoc[],
  q: { readonly text: string; readonly operator?: "AND" | "OR"; readonly filter: IndexFilter; readonly limit: number; readonly cursor?: string },
): { readonly candidates: readonly Candidate[]; readonly nextCursor: string | null; readonly totalExact: number } {
  const qTokens = tokenizeLower(q.text)
  if (qTokens.length === 0) return { candidates: [], nextCursor: null, totalExact: 0 }
  const wsDocs = docs.filter((d) => d.workspaceId === q.filter.workspaceId)
  const scoringDocs =
    q.filter.documentVersionIds === undefined ? wsDocs : wsDocs.filter((d) => matchesFilter(d, q.filter))
  const bm25Scores = computeBm25ForWorkspace(scoringDocs, qTokens, q.operator ?? "AND")
  const filtered = scoringDocs
    .filter((d) => bm25Scores.has(d.docId) && matchesFilter(d, q.filter))
    .map((d) => ({ doc: d, score: bm25Scores.get(d.docId) ?? 0 }))
    .toSorted((a, b) => b.score - a.score || a.doc.docId.localeCompare(b.doc.docId))
  const offset = parseOffsetCursor(q.cursor)
  const slice = filtered.slice(offset, offset + q.limit)
  const nextOffset = offset + slice.length
  return {
    candidates: slice.map((entry, idx) => ({
      docId: entry.doc.docId,
      rank: offset + idx + 1,
      score: entry.score,
      arm: "text" as const,
      matchedFields: detectMatchedFields(entry.doc, qTokens),
    })),
    nextCursor: nextOffset < filtered.length ? String(nextOffset) : null,
    totalExact: filtered.length,
  }
}

function matchesPageSpanFilter(span: PageSpanDoc, filter: PageSpanFilter): boolean {
  return (
    span.workspaceId === filter.workspaceId &&
    matchesStrictIdList(filter.documentVersionIds, span.documentVersionId) &&
    matchesIdList(filter.documentIds, span.documentId) &&
    (!filter.pageNos || filter.pageNos.length === 0 || filter.pageNos.includes(span.pageNo))
  )
}

function scoreFakePageSpans(
  scoped: readonly PageSpanDoc[],
  qTokens: readonly string[],
  operator: "AND" | "OR",
): readonly { readonly span: PageSpanDoc; readonly score: number }[] {
  const tokenLists = new Map<string, string[]>()
  const df = new Map<string, number>()
  let totalLen = 0
  for (const span of scoped) {
    const toks = tokenizeLower(span.text)
    tokenLists.set(span.spanId, toks)
    totalLen += toks.length
    for (const qt of qTokens) {
      if (toks.includes(qt)) df.set(qt, (df.get(qt) ?? 0) + 1)
    }
  }
  const avgdl = totalLen / scoped.length || 1
  const scored: { readonly span: PageSpanDoc; readonly score: number }[] = []
  for (const span of scoped) {
    const score = scoreSingleDocBm25({
      toks: tokenLists.get(span.spanId) ?? [],
      queryTokens: qTokens,
      operator,
      corpusSize: scoped.length,
      avgdl,
      df,
    })
    if (score !== null) scored.push({ span, score })
  }
  return scored.toSorted((a, b) => b.score - a.score || a.span.spanId.localeCompare(b.span.spanId))
}

export function runFakePageSpanQuery(
  spans: readonly PageSpanDoc[],
  q: { readonly text: string; readonly operator?: "AND" | "OR"; readonly filter: PageSpanFilter; readonly limit: number; readonly cursor?: string },
): { readonly candidates: readonly PageSpanCandidate[]; readonly nextCursor: string | null; readonly totalExact: number } {
  const qTokens = tokenizeLower(q.text)
  if (qTokens.length === 0) return { candidates: [], nextCursor: null, totalExact: 0 }
  const scoped = spans.filter((s) => matchesPageSpanFilter(s, q.filter))
  if (scoped.length === 0) return { candidates: [], nextCursor: null, totalExact: 0 }

  const sorted = scoreFakePageSpans(scoped, qTokens, q.operator ?? "AND")
  const offset = parseOffsetCursor(q.cursor)
  const slice = sorted.slice(offset, offset + q.limit)
  const nextOffset = offset + slice.length
  return {
    candidates: slice.map((entry, idx) => ({
      spanId: entry.span.spanId,
      documentId: entry.span.documentId,
      documentVersionId: entry.span.documentVersionId,
      pageNo: entry.span.pageNo,
      spanIndex: entry.span.spanIndex,
      textSha256: entry.span.textSha256,
      normStart: entry.span.normStart,
      normEnd: entry.span.normEnd,
      origStart: entry.span.origStart,
      origEnd: entry.span.origEnd,
      offsetMap: entry.span.offsetMap,
      text: entry.span.text,
      injectionSuspect: entry.span.injectionSuspect,
      rank: offset + idx + 1,
      score: entry.score,
    })),
    nextCursor: nextOffset < sorted.length ? String(nextOffset) : null,
    totalExact: sorted.length,
  }
}

export function runFakeVectorQuery(
  docs: readonly IndexDoc[],
  q: { readonly vector: Float32Array; readonly arm: "vector" | "image"; readonly filter: IndexFilter; readonly limit: number; readonly cursor?: string },
): { readonly candidates: readonly Candidate[]; readonly nextCursor: string | null } {
  const scored: { readonly docId: Id<"itv">; readonly score: number }[] = []
  for (const doc of docs) {
    if (!matchesFilter(doc, q.filter)) continue
    const targetVec = q.arm === "image" ? doc.imageVector : doc.vector
    if (!targetVec) continue
    scored.push({ docId: doc.docId, score: Math.round(cosineSimilarity(q.vector, targetVec) * 1e9) / 1e9 })
  }
  const sorted = scored.toSorted((a, b) => b.score - a.score || a.docId.localeCompare(b.docId))
  const offset = parseOffsetCursor(q.cursor)
  const slice = sorted.slice(offset, offset + q.limit)
  const nextOffset = offset + slice.length
  return {
    candidates: slice.map((entry, idx) => ({
      docId: entry.docId,
      rank: offset + idx + 1,
      score: entry.score,
      arm: q.arm,
      matchedFields: ["vector"] as const,
    })),
    nextCursor: nextOffset < sorted.length ? String(nextOffset) : null,
  }
}
