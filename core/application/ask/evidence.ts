import type {
  EvidenceItem,
  EvidencePack,
  EvidencePageSpan,
  EvidenceValue,
  PageTextCoverageSummary,
} from "../../domain/answer/binding"
import type { CanonicalUnit } from "../../domain/canonical/page.schema"
import type { Id } from "../../domain/ids"
import { scanForInjection } from "../../domain/security/injection-scanner"
import type { SqlWriterLike } from "../deletion/types"
import type { ItemDataPayload, ItemDataService } from "../items/data"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import type { PdfProcessor } from "../ports/pdf"
import type { SearchIndex } from "../ports/search-index"
import type { SearchService } from "../search/service"
import type { SearchHitDto } from "../search/types"

export interface EntityPeriod { entity: string; period: string }

function matches(item: EvidenceItem, pair: EntityPeriod) {
  const entity = pair.entity.toLowerCase()
  return item.values.some((v) => v.value !== null && v.period === pair.period &&
    [...v.headers, ...item.documentEntities].some((s) => s.toLowerCase() === entity))
}

export interface AssembleCombinedPackInput {
  readonly items: readonly EvidenceItem[]
  readonly requested: readonly EntityPeriod[]
  readonly includeSuspect: boolean
  readonly pageSpans?: readonly EvidencePageSpan[]
  readonly pageTextCoverage?: PageTextCoverageSummary
}

function filterPageSpansForPack(
  pageSpans: readonly EvidencePageSpan[],
  includeSuspect: boolean,
  acc: { readonly inaccessibleDocs: Set<string>; readonly excludedSuspect: string[] },
): readonly EvidencePageSpan[] {
  const visible: EvidencePageSpan[] = []
  for (const span of pageSpans) {
    if (!span.entitled) {
      acc.inaccessibleDocs.add(span.documentId)
      continue
    }
    if (span.sourceDeleted) continue
    if (span.suspect && !includeSuspect) {
      acc.excludedSuspect.push(span.spanId)
      continue
    }
    visible.push(span)
  }
  return visible
}

export function assembleCombinedPack(input: AssembleCombinedPackInput): EvidencePack {
  const { items: candidates, requested, includeSuspect } = input
  const visible = candidates.filter((i) => i.entitled && !i.sourceDeleted)
  const items = visible.filter((i) => includeSuspect || !i.suspect)
  const labels = new Map(requested.map((p) => [`${p.entity} ${p.period}`, p]))
  const found = [...labels].filter(([, p]) => items.some((i) => matches(i, p))).map(([label]) => label)
  const inaccessibleDocs = new Set(candidates.filter((i) => !i.entitled).map((i) => i.documentId))
  const excludedSuspect = visible.filter((i) => i.suspect && !includeSuspect).map((i) => i.itemVersionId)
  const filteredSpans = input.pageSpans
    ? filterPageSpansForPack(input.pageSpans, includeSuspect, { inaccessibleDocs, excludedSuspect })
    : undefined

  return {
    items,
    ...(filteredSpans ? { pageSpans: filteredSpans } : {}),
    coverage: {
      requested: [...labels.keys()],
      found,
      missing: [...labels.keys()].filter((l) => !found.includes(l)),
      inaccessible: inaccessibleDocs.size,
      excludedSuspect,
    },
    ...(input.pageTextCoverage ? { pageTextCoverage: input.pageTextCoverage } : {}),
  }
}

export function assemblePack(candidates: readonly EvidenceItem[], requested: readonly EntityPeriod[], includeSuspect: boolean): EvidencePack {
  return assembleCombinedPack({ items: candidates, requested, includeSuspect })
}

function units(u: CanonicalUnit | null | undefined): Pick<EvidenceValue, "unitKind" | "currency" | "scale"> {
  const symbol = u?.symbol
  let currency = u?.currency ?? null
  if (!currency && symbol === "$") currency = "USD"
  if (!currency && symbol && /^[A-Z]{3}$/.test(symbol)) currency = symbol
  let unitKind: EvidenceValue["unitKind"] = "number"
  if (currency || u?.kind === "currency") unitKind = "currency"
  else if (symbol === "%" || u?.kind === "percent") unitKind = "percent"
  else if (symbol === "bp" || u?.kind === "bp") unitKind = "bp"
  return { unitKind, currency, scale: u?.scale ?? 1 }
}

function values(data: ItemDataPayload): EvidenceValue[] {
  if (data.table) {
    const headers = new Map(data.table.cells.filter((c) => c.isHeader).map((c) => [c.id,c.text]))
    return data.table.cells.filter((c) => !c.isHeader && c.value !== null).map((c) => ({
      id:c.id,value:c.value,...units(c.unit), status:c.status ?? "unresolved", errorAbs:null,axisSpan:null,
      headers:[...c.rowHeaderIds,...c.colHeaderIds].flatMap((id) => headers.get(id) ?? []),
      period:c.period?.label ?? null,
    }))
  }
  const chart = data.chart
  if (!chart) return []
  return chart.series.flatMap((series) => {
    const axis = chart.axes.find((a) => a.id === series.axisId)
    const axisSpan = typeof axis?.min === "number" && typeof axis.max === "number" ? Math.abs(axis.max-axis.min) : null
    return series.observations.map((o) => ({
      id:o.id,value:o.y,...units(series.unit ?? axis?.unit), status:o.status,errorAbs:o.error_abs ?? null,axisSpan,
      headers:[series.name, axis?.label ?? ""], period:o.x.period?.label ?? o.x.label ?? String(o.x.value),
    }))
  })
}

function containsSuspect(hit: SearchHitDto, data: ItemDataPayload) {
  const texts = [hit.title,hit.documentTitle,hit.summary,hit.caption ?? "", ...(data.table?.cells.map((c) => c.text) ?? []),
    ...(data.chart?.series.map((s) => s.name) ?? [])]
  return texts.some((s) => scanForInjection(s).suspect)
}

export interface RetrievalDeps {
  writer: SqlWriterLike
  search: SearchService
  itemData: ItemDataService
  getSearchIndex?: () => SearchIndex
  blobs?: BlobStore
  pdf?: Pick<PdfProcessor, "extractPageWordBoxes" | "extractPageWordLayout">
}

async function buildCandidate(
  deps: RetrievalDeps,
  principal: Principal,
  params: { readonly workspaceId: string; readonly hit: SearchHitDto },
): Promise<EvidenceItem | null> {
  const { workspaceId, hit } = params
  const row = deps.writer.readOnly((db) =>
    db
      .prepare(
        `select iv.injection_suspect,iv.acl_scope from item_version iv
         join document d on d.workspace_id=iv.workspace_id and d.published_version_id=iv.document_version_id
         where iv.workspace_id=? and iv.id=? and d.id=? and d.deleted_at is null and iv.status='live'`,
      )
      .get(workspaceId, hit.itemVersionId, hit.documentId) as { injection_suspect: number; acl_scope: string } | undefined,
  )
  if (!row) return null
  const entitled = row.acl_scope === "workspace"
  const base = {
    itemVersionId: hit.itemVersionId,
    documentId: hit.documentId,
    documentVersionId: hit.documentVersionId,
    entitled,
    sourceDeleted: false,
  }
  if (!entitled) {
    return { ...base, title: "", documentEntities: [], cropUrl: "", values: [], suspect: false }
  }
  const data = await deps.itemData.getItemData(principal, hit.itemId, { versionId: hit.itemVersionId })
  if (!data) return null
  return {
    ...base,
    itemId: hit.itemId,
    kind: data.kind,
    pageNo: data.pageNo,
    title: hit.title,
    documentEntities: [hit.documentTitle, ...(hit.publisherName ? [hit.publisherName] : [])],
    cropUrl: data.cropUrl,
    values: values(data),
    suspect: row.injection_suspect === 1 || containsSuspect(hit, data),
  }
}

export async function retrieve(
  deps: RetrievalDeps,
  principal: Principal,
  input: { query: string; requestId: string; allowedVersionIds?: ReadonlySet<string> },
) {
  const { query, requestId, allowedVersionIds } = input
  if (allowedVersionIds && allowedVersionIds.size === 0) return []
  const { workspaceId } = toWorkspaceScope(principal, requestId)
  const filters = allowedVersionIds
    ? { documentVersionIds: [...allowedVersionIds] as Id<"dv">[] }
    : undefined
  const result = await deps.search.search(
    principal,
    { q: query.slice(0, 300), mode: "keyword", limit: 12, ...(filters ? { filters } : {}) },
    { requestId },
  )
  const candidates: EvidenceItem[] = []
  for (const hit of result.data) {
    if (allowedVersionIds && !allowedVersionIds.has(hit.documentVersionId)) continue
    const candidate = await buildCandidate(deps, principal, { workspaceId, hit })
    if (candidate) candidates.push(candidate)
  }
  return candidates
}
