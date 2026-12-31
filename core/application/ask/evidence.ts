import type { EvidenceItem, EvidencePack, EvidenceValue } from "../../domain/answer/binding"
import type { CanonicalUnit } from "../../domain/canonical/page.schema"
import { scanForInjection } from "../../domain/security/injection-scanner"
import type { SqlWriterLike } from "../deletion/types"
import type { ItemDataPayload, ItemDataService } from "../items/data"
import { toWorkspaceScope, type Principal } from "../local/principal"
import type { SearchService } from "../search/service"
import type { SearchHitDto } from "../search/types"

export interface EntityPeriod { entity: string; period: string }

function matches(item: EvidenceItem, pair: EntityPeriod) {
  const entity = pair.entity.toLowerCase()
  return item.values.some((v) => v.value !== null && v.period === pair.period &&
    [...v.headers, ...item.documentEntities].some((s) => s.toLowerCase() === entity))
}

export function assemblePack(candidates: readonly EvidenceItem[], requested: readonly EntityPeriod[], includeSuspect: boolean): EvidencePack {
  const visible = candidates.filter((i) => i.entitled && !i.sourceDeleted)
  const items = visible.filter((i) => includeSuspect || !i.suspect)
  const labels = new Map(requested.map((p) => [`${p.entity} ${p.period}`, p]))
  const found = [...labels].filter(([,p]) => items.some((i) => matches(i,p))).map(([label]) => label)
  return { items, coverage: { requested: [...labels.keys()], found, missing: [...labels.keys()].filter((l) => !found.includes(l)),
    inaccessible: new Set(candidates.filter((i) => !i.entitled).map((i) => i.documentId)).size,
    excludedSuspect: visible.filter((i) => i.suspect && !includeSuspect).map((i) => i.itemVersionId) } }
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

export interface RetrievalDeps { writer: SqlWriterLike; search: SearchService; itemData: ItemDataService }

export async function retrieve(deps: RetrievalDeps, principal: Principal, input: {query:string;requestId:string}) {
  const {query,requestId} = input
  const {workspaceId} = toWorkspaceScope(principal,requestId)
  const result = await deps.search.search(principal,{ q:query.slice(0,300),mode:"keyword",limit:12 },{requestId})
  const candidates: EvidenceItem[] = []
  for (const hit of result.data) {
    const row = deps.writer.readOnly((db) => db.prepare(`select iv.injection_suspect,iv.acl_scope from item_version iv
      join document d on d.workspace_id=iv.workspace_id and d.published_version_id=iv.document_version_id
      where iv.workspace_id=? and iv.id=? and d.id=? and d.deleted_at is null and iv.status='live'`)
      .get(workspaceId,hit.itemVersionId,hit.documentId) as {injection_suspect:number;acl_scope:string} | undefined)
    if (!row) continue
    const entitled = row.acl_scope === "workspace"
    const base = {itemVersionId:hit.itemVersionId, documentId:hit.documentId,documentVersionId:hit.documentVersionId, entitled,sourceDeleted:false}
    if (!entitled) {
      candidates.push({...base,title:"",documentEntities:[],cropUrl:"",values:[],suspect:false})
      continue
    }
    const data = await deps.itemData.getItemData(principal,hit.itemId,{versionId:hit.itemVersionId})
    if (!data) continue
    candidates.push({...base,title:hit.title,documentEntities:[hit.documentTitle, ...(hit.publisherName ? [hit.publisherName] : [])],
      cropUrl:data.cropUrl,values:values(data),suspect:row.injection_suspect === 1 || containsSuspect(hit,data)})
  }
  return candidates
}
