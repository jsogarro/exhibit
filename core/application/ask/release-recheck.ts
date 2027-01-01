import type { PackCoverage } from "../../domain/answer/binding"
import { isRenderedCoverageText, revertDroppedQuoteCoverage } from "../../domain/answer/coverage"
import type { ExhibitCard } from "../../domain/answer/exhibits"
import { coverageText, type ReleasedAnswer, type ReleasedSentence } from "../../domain/answer/release"
import type { Id } from "../../domain/ids"
import type { SqlDbLike } from "../deletion/types"

export interface PinnedScopeAuth {
  readonly scopeStatus: "valid" | "stale"
  readonly allowedVersionIds: ReadonlySet<string>
  readonly pinnedRevisionsByVersionId: ReadonlyMap<string, string>
}

export const EMPTY_STALE_PINNED_SCOPE: PinnedScopeAuth = {
  scopeStatus: "stale",
  allowedVersionIds: new Set<string>(),
  pinnedRevisionsByVersionId: new Map<string, string>(),
}

export function buildPinnedScopeAuth(scope: {
  readonly scopeStatus: "valid" | "stale"
  readonly sources: readonly { readonly documentVersionId: string; readonly contentRevision: string; readonly status: string }[]
}): PinnedScopeAuth {
  const allowedVersionIds = new Set<string>()
  const pinnedRevisionsByVersionId = new Map<string, string>()
  for (const s of scope.sources) {
    if (s.status === "valid") {
      allowedVersionIds.add(s.documentVersionId)
      pinnedRevisionsByVersionId.set(s.documentVersionId, s.contentRevision)
    }
  }
  return { scopeStatus: scope.scopeStatus, allowedVersionIds, pinnedRevisionsByVersionId }
}

export function isItemEntitledLiveInDb(
  db: SqlDbLike,
  ref: { readonly workspaceId: Id<"ws">; readonly documentVersionId: string; readonly itemVersionId: string },
): boolean {
  return (
    db
      .prepare(
        `select 1 from item_version iv
         join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where iv.workspace_id = ? and iv.id = ? and iv.document_version_id = ?
           and iv.status = 'live' and iv.acl_scope = 'workspace'
           and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null`,
      )
      .get(ref.workspaceId, ref.itemVersionId, ref.documentVersionId) !== undefined
  )
}

export function isSpanEntitledLiveInDb(
  db: SqlDbLike,
  ref: { readonly workspaceId: Id<"ws">; readonly documentVersionId: string; readonly pageNo: number; readonly textSha256: string },
): boolean {
  return (
    db
      .prepare(
        `select 1 from page p
         join document_version dv on dv.workspace_id = p.workspace_id and dv.id = p.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where p.workspace_id = ? and p.document_version_id = ? and p.page_no = ? and p.text_sha256 = ?
           and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null
           and not exists (
             select 1 from item_version iv
             where iv.workspace_id = p.workspace_id and iv.document_version_id = p.document_version_id
               and iv.page_no = p.page_no and iv.status = 'live' and iv.acl_scope <> 'workspace'
           )`,
      )
      .get(ref.workspaceId, ref.documentVersionId, ref.pageNo, ref.textSha256) !== undefined
  )
}

function isStandaloneHistoryRefAllowedInDb(
  db: SqlDbLike,
  ref: { readonly workspaceId: string; readonly documentVersionId: string; readonly itemVersionId: string },
): boolean {
  return (
    db
      .prepare(
        `select 1 from document_version v
         join document d on d.workspace_id = v.workspace_id and d.id = v.document_id
         where v.workspace_id = ? and v.id = ? and d.deleted_at is null
           and not exists (
             select 1 from item_version iv
             where iv.workspace_id = v.workspace_id and iv.id = ? and iv.acl_scope <> 'workspace'
           )`,
      )
      .get(ref.workspaceId, ref.documentVersionId, ref.itemVersionId) !== undefined
  )
}

function isStandaloneHistorySpanAllowedInDb(
  db: SqlDbLike,
  ref: { readonly workspaceId: string; readonly documentVersionId: string; readonly pageNo: number; readonly textSha256: string },
): boolean {
  return (
    db
      .prepare(
        `select 1 from page p
         join document_version v on v.workspace_id = p.workspace_id and v.id = p.document_version_id
         join document d on d.workspace_id = v.workspace_id and d.id = v.document_id
         where p.workspace_id = ? and p.document_version_id = ? and p.page_no = ? and p.text_sha256 = ?
           and d.deleted_at is null
           and not exists (
             select 1 from item_version iv
             where iv.workspace_id = p.workspace_id and iv.document_version_id = p.document_version_id
               and iv.page_no = p.page_no and iv.status in ('live', 'superseded') and iv.acl_scope <> 'workspace'
           )`,
      )
      .get(ref.workspaceId, ref.documentVersionId, ref.pageNo, ref.textSha256) !== undefined
  )
}

function isStandaloneHistoryExhibitAllowedInDb(
  db: SqlDbLike,
  workspaceId: string,
  ex: Pick<ExhibitCard, "documentVersionId" | "itemVersionId">,
): boolean {
  return (
    db
      .prepare(
        `select 1 from item_version iv
         join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
         join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
         where iv.workspace_id = ? and iv.id = ? and iv.document_version_id = ?
           and iv.status in ('live', 'superseded') and iv.acl_scope = 'workspace'
           and d.deleted_at is null`,
      )
      .get(workspaceId, ex.itemVersionId, ex.documentVersionId) !== undefined
  )
}

function redactHistorySentence(s: ReleasedSentence): ReleasedSentence {
  const spanRefs = s.spanRefs?.map((sr) => ({
    spanId: sr.spanId, documentId: sr.documentId, documentVersionId: sr.documentVersionId,
    documentTitle: sr.documentTitle, editionPeriod: sr.editionPeriod, pageNo: sr.pageNo,
    textSha256: sr.textSha256, normStart: sr.normStart, normEnd: sr.normEnd,
    origStart: sr.origStart, origEnd: sr.origEnd, quote: "",
  }))
  return { ...s, text: null, inTrash: true, ...(spanRefs ? { spanRefs } : {}) }
}

export function isChatExhibitAllowedInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: string
    readonly exhibit: Pick<ExhibitCard, "documentVersionId" | "itemVersionId" | "contentRevision">
    readonly pinnedScope: PinnedScopeAuth
  },
): boolean {
  const { workspaceId, exhibit, pinnedScope } = params
  if (!pinnedScope.allowedVersionIds.has(exhibit.documentVersionId)) return false
  if (pinnedScope.pinnedRevisionsByVersionId.get(exhibit.documentVersionId) !== exhibit.contentRevision) return false
  return isItemEntitledLiveInDb(db, {
    workspaceId: workspaceId as Id<"ws">,
    documentVersionId: exhibit.documentVersionId,
    itemVersionId: exhibit.itemVersionId,
  })
}

export function filterAuthorizedChatExhibitsInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly exhibits: readonly ExhibitCard[]; readonly pinnedScope: PinnedScopeAuth },
): readonly ExhibitCard[] {
  return params.exhibits.filter((exhibit) =>
    isChatExhibitAllowedInDb(db, { workspaceId: params.workspaceId, exhibit, pinnedScope: params.pinnedScope }),
  )
}

function isChatSentenceCitedAuthorized(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly sentence: ReleasedSentence; readonly pinnedScope: PinnedScopeAuth },
): boolean {
  const { workspaceId, sentence, pinnedScope } = params
  const refsOk = sentence.refs.every(
    (r) =>
      pinnedScope.allowedVersionIds.has(r.documentVersionId) &&
      isItemEntitledLiveInDb(db, { workspaceId, documentVersionId: r.documentVersionId, itemVersionId: r.itemVersionId }),
  )
  const spansOk = (sentence.spanRefs ?? []).every(
    (sr) =>
      pinnedScope.allowedVersionIds.has(sr.documentVersionId) &&
      isSpanEntitledLiveInDb(db, { workspaceId, documentVersionId: sr.documentVersionId, pageNo: sr.pageNo, textSha256: sr.textSha256 }),
  )
  return refsOk && spansOk
}

export function projectChatAnswerWithLiveAccessInDb(
  db: SqlDbLike,
  params: { readonly workspaceId: string; readonly answer: ReleasedAnswer; readonly pinnedScope: PinnedScopeAuth },
): ReleasedAnswer {
  const { workspaceId, answer, pinnedScope } = params
  const wsId = workspaceId as Id<"ws">
  let redactedCited = 0
  const firstPass = answer.sentences.map((s) => {
    const hasCitation = s.refs.length > 0 || (s.spanRefs?.length ?? 0) > 0
    if (!hasCitation) return s
    if (isChatSentenceCitedAuthorized(db, { workspaceId: wsId, sentence: s, pinnedScope })) return s
    redactedCited += 1
    return redactHistorySentence(s)
  })
  const exhibits = answer.exhibits ? filterAuthorizedChatExhibitsInDb(db, { workspaceId, exhibits: answer.exhibits, pinnedScope }) : undefined
  const droppedExhibits = (answer.exhibits?.length ?? 0) - (exhibits?.length ?? 0)
  const shouldRedactDerived = pinnedScope.scopeStatus !== "valid" || redactedCited > 0 || droppedExhibits > 0
  if (!shouldRedactDerived) return { ...answer, sentences: firstPass, ...(exhibits ? { exhibits } : {}) }
  const sentences = firstPass.map((s) => (s.refs.length === 0 && (s.spanRefs?.length ?? 0) === 0 ? redactHistorySentence(s) : s))
  const coverage: PackCoverage = {
    requested: [], found: [], missing: [], excludedSuspect: [],
    inaccessible: Math.max(answer.coverage.inaccessible, redactedCited + droppedExhibits, 1),
  }
  return {
    askId: answer.askId, sentences, withheld: answer.withheld, coverage, state: answer.state,
    ...(answer.capReached ? { capReached: answer.capReached } : {}),
    ...(exhibits ? { exhibits } : {}),
  }
}

export function projectAnswerWithLiveAccessInDb(db: SqlDbLike, workspaceId: string, answer: ReleasedAnswer): ReleasedAnswer {
  const sentences = answer.sentences.map((s) => {
    const refsOk = s.refs.every((r) => isStandaloneHistoryRefAllowedInDb(db, { workspaceId, documentVersionId: r.documentVersionId, itemVersionId: r.itemVersionId }))
    const spansOk = (s.spanRefs ?? []).every((sr) => isStandaloneHistorySpanAllowedInDb(db, { workspaceId, documentVersionId: sr.documentVersionId, pageNo: sr.pageNo, textSha256: sr.textSha256 }))
    return refsOk && spansOk ? s : redactHistorySentence(s)
  })
  const exhibits = answer.exhibits ? answer.exhibits.filter((ex) => isStandaloneHistoryExhibitAllowedInDb(db, workspaceId, ex)) : undefined
  return { ...answer, sentences, ...(exhibits ? { exhibits } : {}) }
}

const toQuoteSupports = (list: readonly ReleasedSentence[]) =>
  list.flatMap((s) => (s.spanRefs ?? []).map((sr) => ({ quote: sr.quote, documentTitle: sr.documentTitle, editionPeriod: sr.editionPeriod })))

function refreshCoverageSentences(kept: readonly ReleasedSentence[], rendered: string | null): readonly ReleasedSentence[] {
  if (rendered === null) return kept
  return kept.map((s) =>
    s.refs.length === 0 && (s.spanRefs?.length ?? 0) === 0 && isRenderedCoverageText(s.text) ? { ...s, text: rendered } : s,
  )
}

function isSentenceLiveInDb(db: SqlDbLike, workspaceId: Id<"ws">, s: ReleasedSentence): boolean {
  const itemOk = s.refs.every((r) => isItemEntitledLiveInDb(db, { workspaceId, documentVersionId: r.documentVersionId, itemVersionId: r.itemVersionId }))
  if (!itemOk) return false
  return (s.spanRefs ?? []).every((sr) => isSpanEntitledLiveInDb(db, { workspaceId, documentVersionId: sr.documentVersionId, pageNo: sr.pageNo, textSha256: sr.textSha256 }))
}

export function recheckAnswerBeforeReleaseInDb(db: SqlDbLike, workspaceId: Id<"ws">, answer: ReleasedAnswer): ReleasedAnswer {
  const kept: ReleasedSentence[] = []
  const dropped: ReleasedSentence[] = []
  for (const s of answer.sentences) {
    if (isSentenceLiveInDb(db, workspaceId, s)) kept.push(s)
    else dropped.push(s)
  }
  const exhibits = answer.exhibits?.filter((ex) => isItemEntitledLiveInDb(db, { workspaceId, documentVersionId: ex.documentVersionId, itemVersionId: ex.itemVersionId }))
  const droppedExhibits = (answer.exhibits?.length ?? 0) - (exhibits?.length ?? 0)
  if (dropped.length === 0 && droppedExhibits === 0) return answer
  const coverage = revertDroppedQuoteCoverage({
    coverage: answer.coverage,
    droppedQuotes: toQuoteSupports(dropped),
    survivingQuotes: toQuoteSupports(kept),
    survivingNumericTexts: kept.flatMap((s) => (s.refs.length > 0 && s.text !== null ? [s.text] : [])),
  })
  const sentences = refreshCoverageSentences(kept, coverage === answer.coverage ? null : coverageText(coverage))
  const withheld = { count: answer.withheld.count + dropped.length, byReason: { ...answer.withheld.byReason, source_deleted: answer.withheld.byReason.source_deleted + dropped.length } }
  const claims = sentences.filter((s) => s.refs.length > 0 || (s.spanRefs?.length ?? 0) > 0).length
  const state = claims === 0 && (exhibits?.length ?? 0) === 0 ? "abstained" : "partial"
  return { ...answer, sentences, coverage, withheld, state, ...(exhibits ? { exhibits } : {}) }
}
