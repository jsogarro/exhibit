import type { Hasher, Id } from "../../domain/ids"
import { chunkPageTextSpans, classifyPageTextState } from "../../domain/search/page-spans"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { PageSpanDoc, PageSpanVersionEntry, SearchIndex } from "../ports/search-index"
import { readPageTextBlob } from "./page-context"
import type {
  IndexablePageRow,
  IndexCatalogStore,
  PageTextBackfillResult,
  PageTextIndexResult,
  PageTextPageOutcome,
} from "./types"

function emptyIndexResult(): PageTextIndexResult {
  return {
    indexedPages: 0,
    indexedSpans: 0,
    blankPages: 0,
    scanNoTextPages: 0,
    missingTextPages: 0,
    failedImportPages: 0,
    pages: [],
  }
}

function summarizeOutcomes(outcomes: readonly PageTextPageOutcome[]): PageTextIndexResult {
  let indexedPages = 0
  let indexedSpans = 0
  let blankPages = 0
  let scanNoTextPages = 0
  let missingTextPages = 0
  let failedImportPages = 0
  for (const o of outcomes) {
    if (o.state === "indexed") {
      indexedPages += 1
      indexedSpans += o.spanCount
    } else if (o.state === "blank") blankPages += 1
    else if (o.state === "scan_no_text") scanNoTextPages += 1
    else if (o.state === "missing_text") missingTextPages += 1
    else failedImportPages += 1
  }
  return { indexedPages, indexedSpans, blankPages, scanNoTextPages, missingTextPages, failedImportPages, pages: outcomes }
}

async function loadPageTextCached(params: {
  readonly blobs?: BlobStore
  readonly scope: WorkspaceScope
  readonly sha256: string | null
  readonly cache: Map<string, string | null>
}): Promise<string | null> {
  if (!params.blobs || !params.sha256) return null
  const cached = params.cache.get(params.sha256)
  if (cached !== undefined) return cached
  const text = await readPageTextBlob(params.blobs, params.scope, params.sha256)
  params.cache.set(params.sha256, text)
  return text
}

async function processSinglePage(params: {
  readonly page: IndexablePageRow
  readonly corpusId: string
  readonly scope: WorkspaceScope
  readonly blobs?: BlobStore
  readonly hasher: Hasher
  readonly cache: Map<string, string | null>
}): Promise<{ readonly spans: readonly PageSpanDoc[]; readonly outcome: PageTextPageOutcome }> {
  const { page } = params
  const rawText =
    page.status === "ok" || page.status === "partial"
      ? await loadPageTextCached({ blobs: params.blobs, scope: params.scope, sha256: page.textSha256, cache: params.cache })
      : null
  const state = classifyPageTextState({ status: page.status, hasText: page.hasText, textSha256: page.textSha256 }, rawText)
  const spans =
    state === "indexed" && page.textSha256 && rawText !== null
      ? chunkPageTextSpans({
          hasher: params.hasher,
          workspaceId: page.workspaceId,
          corpusId: params.corpusId,
          documentId: page.documentId,
          documentVersionId: page.documentVersionId,
          pageNo: page.pageNo,
          textSha256: page.textSha256,
          rawText,
        })
      : []
  return {
    spans,
    outcome: {
      documentVersionId: page.documentVersionId,
      pageNo: page.pageNo,
      state,
      spanCount: spans.length,
      textSha256: page.textSha256,
      failureReason: page.failureReason,
    },
  }
}

async function buildSpansForPages(params: {
  readonly pages: readonly IndexablePageRow[]
  readonly corpusId: string
  readonly scope: WorkspaceScope
  readonly blobs?: BlobStore
  readonly hasher: Hasher
}): Promise<{ readonly spans: readonly PageSpanDoc[]; readonly result: PageTextIndexResult }> {
  const cache = new Map<string, string | null>()
  const spans: PageSpanDoc[] = []
  const outcomes: PageTextPageOutcome[] = []
  for (const page of params.pages) {
    const res = await processSinglePage({
      page,
      corpusId: params.corpusId,
      scope: params.scope,
      blobs: params.blobs,
      hasher: params.hasher,
      cache,
    })
    spans.push(...res.spans)
    outcomes.push(res.outcome)
  }
  return { spans, result: summarizeOutcomes(outcomes) }
}

export async function indexVersionPageText(params: {
  readonly index: SearchIndex
  readonly store: IndexCatalogStore
  readonly blobs?: BlobStore
  readonly hasher: Hasher
  readonly corpusId: string
  readonly scope: WorkspaceScope
  readonly documentVersionId: Id<"dv">
}): Promise<PageTextIndexResult> {
  if (!params.index.upsertPageSpans || !params.store.listVersionPages) return emptyIndexResult()
  const pages = await params.store.listVersionPages(params.scope.workspaceId, params.documentVersionId)
  await params.index.deletePageSpansByVersions?.(params.scope.workspaceId, [params.documentVersionId])
  const { spans, result } = await buildSpansForPages({
    pages,
    corpusId: params.corpusId,
    scope: params.scope,
    blobs: params.blobs,
    hasher: params.hasher,
  })
  if (spans.length > 0) await params.index.upsertPageSpans(spans)
  return result
}

function versionSignature(pages: readonly { readonly pageNo: number; readonly textSha256: string | null }[]): string {
  return pages
    .filter((p) => p.textSha256 !== null)
    .toSorted((a, b) => a.pageNo - b.pageNo)
    .map((p) => `${String(p.pageNo)}:${p.textSha256 ?? ""}`)
    .join("|")
}

function planPageTextDiff(params: {
  readonly livePages: readonly IndexablePageRow[]
  readonly existingEntries: readonly PageSpanVersionEntry[]
  readonly mode: "backfill" | "rebuild"
}): {
  readonly staleVersions: readonly Id<"dv">[]
  readonly refreshVersions: readonly Id<"dv">[]
  readonly targetPages: readonly IndexablePageRow[]
} {
  const liveByVersion = new Map<Id<"dv">, IndexablePageRow[]>()
  for (const page of params.livePages) {
    const list = liveByVersion.get(page.documentVersionId) ?? []
    list.push(page)
    liveByVersion.set(page.documentVersionId, list)
  }
  const existingByVersion = new Map<Id<"dv">, { readonly pageNo: number; readonly textSha256: string }[]>()
  for (const e of params.existingEntries) {
    const list = existingByVersion.get(e.documentVersionId) ?? []
    list.push({ pageNo: e.pageNo, textSha256: e.textSha256 })
    existingByVersion.set(e.documentVersionId, list)
  }
  const staleVersions = Array.from(existingByVersion.keys()).filter(
    (dvId) => params.mode === "rebuild" || !liveByVersion.has(dvId),
  )
  const refreshVersions: Id<"dv">[] = []
  const targetPages: IndexablePageRow[] = []
  for (const [dvId, verPages] of liveByVersion) {
    if (params.mode === "rebuild" || versionSignature(verPages) !== versionSignature(existingByVersion.get(dvId) ?? [])) {
      refreshVersions.push(dvId)
      targetPages.push(...verPages)
    }
  }
  return { staleVersions, refreshVersions, targetPages }
}

export async function backfillOrRebuildPageText(params: {
  readonly index: SearchIndex
  readonly store: IndexCatalogStore
  readonly blobs?: BlobStore
  readonly hasher: Hasher
  readonly corpusId: string
  readonly scope: WorkspaceScope
  readonly mode: "backfill" | "rebuild"
}): Promise<PageTextBackfillResult> {
  if (!params.index.upsertPageSpans || !params.store.listLivePages) {
    return { ...emptyIndexResult(), deletedVersions: 0, indexedVersions: 0 }
  }
  await params.index.ensure()
  const [livePages, existingEntries] = await Promise.all([
    params.store.listLivePages(params.scope.workspaceId),
    params.index.listPageSpanVersions?.(params.scope.workspaceId) ?? Promise.resolve([]),
  ])
  const diff = planPageTextDiff({ livePages, existingEntries, mode: params.mode })
  if (diff.staleVersions.length > 0) {
    await params.index.deletePageSpansByVersions?.(params.scope.workspaceId, diff.staleVersions)
  }
  if (params.mode === "backfill" && diff.refreshVersions.length > 0) {
    await params.index.deletePageSpansByVersions?.(params.scope.workspaceId, diff.refreshVersions)
  }
  const { spans, result } = await buildSpansForPages({
    pages: diff.targetPages,
    corpusId: params.corpusId,
    scope: params.scope,
    blobs: params.blobs,
    hasher: params.hasher,
  })
  if (spans.length > 0) await params.index.upsertPageSpans(spans)
  return { ...result, deletedVersions: diff.staleVersions.length, indexedVersions: diff.refreshVersions.length }
}
