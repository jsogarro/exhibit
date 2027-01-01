import type { EvidencePageSpan, PageTextCoverageSummary } from "../../domain/answer/binding"
import type { Id } from "../../domain/ids"
import { buildFtsFallbackQueries } from "../../domain/search/fts-query"
import { scanForInjection } from "../../domain/security/injection-scanner"
import type { SqlWriterLike } from "../deletion/types"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { PageSpanCandidate, PageSpanFilter, SearchIndex } from "../ports/search-index"

export const PAGE_SPAN_RETRIEVAL_LIMIT = 12

export interface PageEvidenceDeps {
  readonly writer: SqlWriterLike
  readonly getSearchIndex?: () => SearchIndex
}

interface PageMetaRow {
  readonly title: string
  readonly edition_period: string | null
  readonly text_sha256: string | null
  readonly status: string
  readonly has_restricted: number
}

interface PinnedPageRow {
  readonly document_version_id: string
  readonly page_no: number
  readonly has_text: number
  readonly text_sha256: string | null
  readonly status: string
}

interface MutablePageCoverage {
  indexedPages: number
  blankPages: number
  scanNoTextPages: number
  missingTextPages: number
  failedImportPages: number
}

function appendUniqueSpans(
  target: PageSpanCandidate[],
  seen: Set<string>,
  incoming: readonly PageSpanCandidate[],
): void {
  for (const cand of incoming) {
    if (target.length >= PAGE_SPAN_RETRIEVAL_LIMIT) return
    if (seen.has(cand.spanId)) continue
    seen.add(cand.spanId)
    target.push(cand)
  }
}

function readPageMetaRow(
  writer: SqlWriterLike,
  workspaceId: Id<"ws">,
  cand: PageSpanCandidate,
): PageMetaRow | undefined {
  return writer.readOnly((db) =>
    db
      .prepare(
        `select coalesce(d.title, 'Untitled report') as title,
                coalesce(e.period_date, e.published_date) as edition_period,
                p.text_sha256, p.status,
                exists (
                  select 1 from item_version iv
                  where iv.workspace_id = p.workspace_id
                    and iv.document_version_id = p.document_version_id
                    and iv.page_no = p.page_no
                    and iv.status = 'live'
                    and iv.acl_scope <> 'workspace'
                ) as has_restricted
         from page p
         join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
         where p.workspace_id = ?
           and p.document_version_id = ?
           and p.page_no = ?
           and d.id = ?
           and dv.state = 'published'
           and d.published_version_id = dv.id
           and d.deleted_at is null`,
      )
      .get(workspaceId, cand.documentVersionId, cand.pageNo, cand.documentId) as PageMetaRow | undefined,
  )
}

function buildPageSpanEvidence(
  writer: SqlWriterLike,
  workspaceId: Id<"ws">,
  cand: PageSpanCandidate,
): EvidencePageSpan | null {
  const row = readPageMetaRow(writer, workspaceId, cand)
  if (!row || (row.status !== "ok" && row.status !== "partial") || row.text_sha256 !== cand.textSha256) return null

  const entitled = row.has_restricted === 0
  const base = {
    spanId: cand.spanId,
    documentId: cand.documentId,
    documentVersionId: cand.documentVersionId,
    pageNo: cand.pageNo,
    spanIndex: cand.spanIndex,
    textSha256: cand.textSha256,
    normStart: cand.normStart,
    normEnd: cand.normEnd,
    origStart: cand.origStart,
    origEnd: cand.origEnd,
    entitled,
    sourceDeleted: false,
  }
  if (!entitled) {
    return { ...base, documentTitle: "", editionPeriod: null, offsetMap: [], text: "", suspect: false }
  }
  const suspect =
    cand.injectionSuspect || scanForInjection(cand.text).suspect || scanForInjection(row.title).suspect
  return {
    ...base,
    documentTitle: row.title,
    editionPeriod: row.edition_period,
    offsetMap: cand.offsetMap,
    text: cand.text,
    suspect,
  }
}

async function queryScopedPageSpanCandidates(
  index: SearchIndex,
  trimmed: string,
  filter: PageSpanFilter,
): Promise<readonly PageSpanCandidate[]> {
  if (!index.queryPageSpans) return []
  const queries = buildFtsFallbackQueries(trimmed)
  if (!queries.primary) return []

  const andRes = await index.queryPageSpans({
    text: trimmed,
    operator: "AND",
    filter,
    limit: PAGE_SPAN_RETRIEVAL_LIMIT,
  })
  const combined: PageSpanCandidate[] = []
  const seen = new Set<string>()
  appendUniqueSpans(combined, seen, andRes.candidates)

  if (queries.fallback && combined.length < PAGE_SPAN_RETRIEVAL_LIMIT) {
    const orRes = await index.queryPageSpans({
      text: trimmed,
      operator: "OR",
      filter,
      limit: PAGE_SPAN_RETRIEVAL_LIMIT,
    })
    appendUniqueSpans(combined, seen, orRes.candidates)
  }
  return combined
}

export async function retrievePageSpans(
  deps: PageEvidenceDeps,
  principal: Principal,
  input: { readonly query: string; readonly requestId: string; readonly allowedVersionIds?: ReadonlySet<string> },
): Promise<EvidencePageSpan[]> {
  const { query, requestId, allowedVersionIds } = input
  if (allowedVersionIds?.size === 0) return []
  const index = deps.getSearchIndex?.()
  if (!index?.queryPageSpans) return []

  const { workspaceId } = toWorkspaceScope(principal, requestId)
  const filter: PageSpanFilter = {
    workspaceId,
    ...(allowedVersionIds ? { documentVersionIds: [...allowedVersionIds] as Id<"dv">[] } : {}),
  }
  const combined = await queryScopedPageSpanCandidates(index, query.slice(0, 300), filter)
  const spans: EvidencePageSpan[] = []
  for (const cand of combined) {
    if (allowedVersionIds && !allowedVersionIds.has(cand.documentVersionId)) continue
    const span = buildPageSpanEvidence(deps.writer, workspaceId, cand)
    if (span) spans.push(span)
  }
  return spans
}

function classifyPinnedPageBucket(
  row: PinnedPageRow,
  indexedKeys: ReadonlySet<string>,
): keyof PageTextCoverageSummary {
  if (row.status === "blank") return "blankPages"
  if (row.status !== "ok" && row.status !== "partial") return "failedImportPages"
  const key = row.text_sha256 ? `${row.document_version_id}|${String(row.page_no)}|${row.text_sha256}` : null
  if (key && indexedKeys.has(key)) return "indexedPages"
  if (!row.text_sha256 && row.has_text === 0) return "scanNoTextPages"
  return "missingTextPages"
}

export async function summarizePinnedPageTextCoverage(
  deps: PageEvidenceDeps,
  workspaceId: Id<"ws">,
  allowedVersionIds: ReadonlySet<string>,
): Promise<PageTextCoverageSummary> {
  const counts: MutablePageCoverage = {
    indexedPages: 0,
    blankPages: 0,
    scanNoTextPages: 0,
    missingTextPages: 0,
    failedImportPages: 0,
  }
  if (allowedVersionIds.size === 0) return counts

  const versionIds = [...allowedVersionIds]
  const placeholders = versionIds.map(() => "?").join(", ")
  const rows = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select p.document_version_id, p.page_no, p.has_text, p.text_sha256, p.status
         from page p
         join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where p.workspace_id = ?
           and p.document_version_id in (${placeholders})
           and dv.state = 'published'
           and d.published_version_id = dv.id
           and d.deleted_at is null`,
      )
      .all(workspaceId, ...versionIds) as PinnedPageRow[],
  )
  const indexedEntries = (await deps.getSearchIndex?.().listPageSpanVersions?.(workspaceId)) ?? []
  const indexedKeys = new Set(
    indexedEntries
      .filter((e) => e.spanCount > 0)
      .map((e) => `${e.documentVersionId}|${String(e.pageNo)}|${e.textSha256}`),
  )
  for (const row of rows) counts[classifyPinnedPageBucket(row, indexedKeys)] += 1
  return counts
}
