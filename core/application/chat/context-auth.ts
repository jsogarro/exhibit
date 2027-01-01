import type { ExhibitCard } from "../../domain/answer/exhibits"
import type { ReleasedAnswer, ReleasedSentence } from "../../domain/answer/release"
import { extractPeriodsFromText, normLabel } from "../../domain/chat/follow-up"
import type { Id } from "../../domain/ids"
import { scanForInjection } from "../../domain/security/injection-scanner"
import { isItemEntitledLiveInDb } from "../ask/release-recheck"
import type { SqlDbLike } from "../deletion/types"

function stripPeriodsFromLabel(label: string, periods: readonly string[]): string {
  let out = label
  for (const p of periods) out = out.replace(p, " ")
  return out.trim()
}

export function formatAuthorizedExhibitsSummary(exhibits: readonly ExhibitCard[]): string {
  const parts = exhibits.map((ex) => {
    const edition = ex.editionPeriod ? `, ${ex.editionPeriod}` : ""
    return `${ex.kind} "${ex.title}" (${ex.documentTitle}${edition})`
  })
  return `Shown exhibits: ${parts.join("; ")}.`
}

function addExtractedPeriods(target: Set<string>, text: string | null | undefined): void {
  if (!text) return
  for (const p of extractPeriodsFromText(text)) target.add(p)
}

function collectFoundCoverageAnchors(
  foundLabels: readonly string[],
  entities: Set<string>,
  periods: Set<string>,
): void {
  for (const foundLabel of foundLabels) {
    const labelPeriods = extractPeriodsFromText(foundLabel)
    for (const p of labelPeriods) periods.add(p)
    const ent = stripPeriodsFromLabel(foundLabel, labelPeriods)
    if (ent.length > 0) entities.add(ent)
  }
}

function collectExhibitAnchors(
  exhibits: readonly ExhibitCard[],
  entities: Set<string>,
  periods: Set<string>,
): void {
  for (const ex of exhibits) {
    const titlePeriods = extractPeriodsFromText(ex.title)
    for (const p of titlePeriods) periods.add(p)
    const ent = stripPeriodsFromLabel(ex.title, titlePeriods)
    if (ent.length > 0) entities.add(ent)
    addExtractedPeriods(periods, ex.editionPeriod)
    addExtractedPeriods(periods, ex.caption)
  }
}

export function extractAnchorsFromAuthorizedContent(params: {
  readonly answer: ReleasedAnswer
  readonly sentences: readonly ReleasedSentence[]
  readonly exhibits: readonly ExhibitCard[]
}): { readonly entities: readonly string[]; readonly periods: readonly string[] } {
  const { answer, sentences, exhibits } = params
  const entities = new Set<string>()
  const periods = new Set<string>()
  const citedCount = answer.sentences.filter((s) => s.refs.length > 0 || (s.spanRefs?.length ?? 0) > 0).length
  if (sentences.length > 0 && sentences.length === citedCount) {
    collectFoundCoverageAnchors(answer.coverage.found, entities, periods)
  }
  for (const s of sentences) addExtractedPeriods(periods, s.text)
  collectExhibitAnchors(exhibits, entities, periods)
  return { entities: Array.from(entities), periods: Array.from(periods) }
}

function isExhibitMetadataClean(ex: ExhibitCard, includeSuspect: boolean): boolean {
  if (includeSuspect) return true
  if (scanForInjection(ex.title).suspect || scanForInjection(ex.documentTitle).suspect) return false
  return !ex.caption || !scanForInjection(ex.caption).suspect
}

export function reprojectAuthorizedExhibitsForContext(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly allowedVersionIds: ReadonlySet<string>
    readonly pinnedRevisionsByVersionId?: ReadonlyMap<string, string>
    readonly includeSuspect: boolean
    readonly exhibits: readonly ExhibitCard[]
  },
): readonly ExhibitCard[] {
  const { workspaceId, allowedVersionIds, pinnedRevisionsByVersionId, includeSuspect, exhibits } = params
  return exhibits.filter((ex) => {
    if (ex.inTrash || !allowedVersionIds.has(ex.documentVersionId)) return false
    if (pinnedRevisionsByVersionId && pinnedRevisionsByVersionId.get(ex.documentVersionId) !== ex.contentRevision) {
      return false
    }
    if (!isExhibitMetadataClean(ex, includeSuspect)) return false
    return isItemEntitledLiveInDb(db, {
      workspaceId,
      documentVersionId: ex.documentVersionId,
      itemVersionId: ex.itemVersionId,
    })
  })
}

function addNormLabel(target: Set<string>, value: string | null | undefined): void {
  if (!value) return
  const key = normLabel(value)
  if (key.length > 0) target.add(key)
}

function collectVersionDocLabels(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly versionIds: readonly string[]; readonly placeholders: string },
  labels: Set<string>,
): void {
  const rows = db
    .prepare(
      `select d.title as doc_title, pub.name as pub_name, ps.name as series_name,
              e.label as edn_label, e.period_date, e.published_date
       from document_version dv
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       left join publisher pub on pub.workspace_id = d.workspace_id and pub.id = d.publisher_id
       left join publication_series ps on ps.workspace_id = d.workspace_id and ps.id = d.series_id
       left join edition e on e.workspace_id = d.workspace_id and e.id = d.edition_id
       where dv.workspace_id = ? and dv.id in (${params.placeholders})
         and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null`,
    )
    .all(params.workspaceId, ...params.versionIds) as {
    readonly doc_title: string | null
    readonly pub_name: string | null
    readonly series_name: string | null
    readonly edn_label: string | null
    readonly period_date: string | null
    readonly published_date: string | null
  }[]
  for (const r of rows) {
    addNormLabel(labels, r.doc_title)
    addNormLabel(labels, r.pub_name)
    addNormLabel(labels, r.series_name)
    addNormLabel(labels, r.edn_label)
    addNormLabel(labels, r.period_date)
    addNormLabel(labels, r.published_date)
  }
}

function collectVersionItemAndSeriesLabels(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly versionIds: readonly string[]; readonly placeholders: string },
  labels: Set<string>,
): void {
  const items = db
    .prepare(
      `select iv.title from item_version iv
       join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where iv.workspace_id = ? and iv.document_version_id in (${params.placeholders})
         and iv.status = 'live' and iv.acl_scope = 'workspace'
         and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null`,
    )
    .all(params.workspaceId, ...params.versionIds) as { readonly title: string | null }[]
  for (const r of items) addNormLabel(labels, r.title)

  const seriesRows = db
    .prepare(
      `select s.name, s.legend_label, o.x_label, o.x_time
       from series s
       join item_version iv on iv.workspace_id = s.workspace_id and iv.id = s.item_version_id
       join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       left join observation o on o.workspace_id = s.workspace_id and o.series_id = s.id
       where s.workspace_id = ? and iv.document_version_id in (${params.placeholders})
         and iv.status = 'live' and iv.acl_scope = 'workspace'
         and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null`,
    )
    .all(params.workspaceId, ...params.versionIds) as {
    readonly name: string | null
    readonly legend_label: string | null
    readonly x_label: string | null
    readonly x_time: string | null
  }[]
  for (const r of seriesRows) {
    addNormLabel(labels, r.name)
    addNormLabel(labels, r.legend_label)
    addNormLabel(labels, r.x_label)
    addNormLabel(labels, r.x_time)
  }
}

function collectVersionCellLabels(
  db: SqlDbLike,
  params: { readonly workspaceId: Id<"ws">; readonly versionIds: readonly string[]; readonly placeholders: string },
  labels: Set<string>,
): void {
  const cells = db
    .prepare(
      `select tc.is_header, tc.text, tc.period_label
       from table_cell tc
       join item_version iv on iv.workspace_id = tc.workspace_id and iv.id = tc.item_version_id
       join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where tc.workspace_id = ? and iv.document_version_id in (${params.placeholders})
         and iv.status = 'live' and iv.acl_scope = 'workspace'
         and dv.state = 'published' and d.published_version_id = dv.id and d.deleted_at is null`,
    )
    .all(params.workspaceId, ...params.versionIds) as {
    readonly is_header: number
    readonly text: string | null
    readonly period_label: string | null
  }[]
  for (const r of cells) {
    if (r.is_header === 1) addNormLabel(labels, r.text)
    addNormLabel(labels, r.period_label)
  }
}

export function filterAuthorizedClarificationCandidates(
  db: SqlDbLike,
  params: {
    readonly workspaceId: Id<"ws">
    readonly allowedVersionIds: ReadonlySet<string>
    readonly includeSuspect: boolean
    readonly candidates: readonly string[]
  },
): readonly string[] {
  const versionIds = Array.from(params.allowedVersionIds)
  if (versionIds.length === 0 || params.candidates.length === 0) return []
  const placeholders = versionIds.map(() => "?").join(", ")
  const labels = new Set<string>()
  const queryParams = { workspaceId: params.workspaceId, versionIds, placeholders }
  collectVersionDocLabels(db, queryParams, labels)
  collectVersionItemAndSeriesLabels(db, queryParams, labels)
  collectVersionCellLabels(db, queryParams, labels)
  return params.candidates.filter(
    (cand) =>
      labels.has(normLabel(cand)) && (params.includeSuspect || !scanForInjection(cand).suspect),
  )
}
