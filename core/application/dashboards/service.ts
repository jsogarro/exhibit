import { bindWidget } from "../../domain/dashboards/binder"
import { definitionSchema, type Definition, type Widget } from "../../domain/dashboards/definition.schema"
import type { Id } from "../../domain/ids"
import type { ItemCitationService } from "../items/citation"
import type { ItemDataService } from "../items/data"
import { createItemPlotlyService } from "../items/plotly"
import { dashboardTileSourceUrl } from "../items/source"
import { toWorkspaceScope, type Principal } from "../local/principal"
import { current, currentSelect, DashboardError, finishWrite, sourceRef, writeVersion, type DashboardRow, type Storage } from "./repository"

export interface DashboardDeps extends Storage {
  itemData: ItemDataService
  citations: ItemCitationService
}
export interface Edit {
  title?: string; definition?: Definition; ifMatch?: string | null; restore?: string
}
function decode(row: DashboardRow) {
  const { json,...rest } = row
  return { ...rest, definition: definitionSchema.parse(JSON.parse(json)) }
}

async function validated(deps: DashboardDeps, p: Principal, definition: Definition) {
  const ws = toWorkspaceScope(p,"binding").workspaceId
  const versions = new Map<string,string>()
  for (const widget of definition.widgets) {
    const ref = deps.writer.readOnly(db => sourceRef(db,ws,widget))
    if (!ref) throw new DashboardError("invalid")
    const data = await deps.itemData.getItemData(p,widget.itemId as Id<"itm">,{ versionId: ref.version })
    const evidence = data ? [{ itemId: data.itemId, entitled: true, kind: data.kind, series: data.chart?.series.map(s => s.name) ?? [] }] : []
    if (!bindWidget(widget,evidence)) throw new DashboardError("invalid")
    versions.set(widget.id,ref.version)
  }
  return versions
}

async function render(deps: DashboardDeps, p: Principal, tile: { w: Widget; versionId: Id<"itv"> }) {
  const { w,versionId } = tile
  const itemId = w.itemId as Id<"itm">
  const options = { versionId }
  const itemData: ItemDataService = { ...deps.itemData, async getCanonicalItem(...args) {
    const loaded = await deps.itemData.getCanonicalItem(...args)
    const names = w.input.seriesRefs
    if (!loaded?.payload.chart || !names) return loaded
    const chart = { ...loaded.payload.chart, series: loaded.payload.chart.series.filter(s => names.includes(s.name)) }
    return { payload: { ...loaded.payload, chart }, canonical: loaded.canonical && { ...loaded.canonical, chart } }
  } }
  const chart = await createItemPlotlyService({ itemData }).getItemPlotly(p,itemId,options)
  const citation = await deps.citations.getItemCitation(p,itemId,options)
  if (!chart || !citation) return { id: w.id, inaccessible: true }
  return { ...w, cropUrl: chart.cropUrl + "?version=" + versionId, citation, sourceUrl: dashboardTileSourceUrl(itemId,versionId), figure: chart.redraw }
}

interface SaveInput extends Edit {
  id: string; requestId: string; create?: "prompt" | "user_edit"
}

function checkVersion(parent: DashboardRow, match?: string | null) {
  if (!match) throw new DashboardError("required")
  if (match !== '"' + parent.versionId + '"') throw new DashboardError("stale")
}

function restoredDefinition(deps: DashboardDeps, ws: string, edit: SaveInput) {
  if (!edit.restore) return edit.definition
  const source = deps.writer.readOnly(db => db.prepare("select definition_json from dashboard_version where workspace_id=? and dashboard_id=? and id=?")
    .get(ws,edit.id,edit.restore)) as { definition_json: string } | undefined
  if (!source) throw new DashboardError("missing")
  return definitionSchema.parse(JSON.parse(source.definition_json))
}

async function save(deps: DashboardDeps, p: Principal, edit: SaveInput) {
  const { writer } = deps
  const { create,id,requestId } = edit
  const ws = toWorkspaceScope(p,requestId).workspaceId
  const definition = restoredDefinition(deps,ws,edit)
  const refs = definition && await validated(deps,p,definition)
  const action = edit.restore ? "dashboard.restore" : "dashboard.edit"
  const origin = edit.restore ? "revert" : "user_edit"
  return writer.unitOfWork(async db => {
    const parent = create ? undefined : current(db,ws,id)
    if (parent && !edit.restore) checkVersion(parent,edit.ifMatch)
    const def = definition ?? (parent && decode(parent).definition)
    if (!def) throw new DashboardError("invalid")
    if (refs && def.widgets.some(w => refs.get(w.id) !== sourceRef(db,ws,w)?.version)) throw new DashboardError("invalid")
    const body = writeVersion(db,deps,{ principal: p,id,parent,definition: def,origin: create ?? origin,title: edit.title ?? parent?.title ?? "Dashboard" })
    if (create === "prompt") {
      db.prepare("update job set progress_json=? where workspace_id=? and id=?").run(JSON.stringify({ dashboardId: id,coverageNote: def.coverageNote }),ws,requestId)
      return body
    }
    return finishWrite(db,deps,{ p,requestId,id,body,status: create ? 201 : 200,action: create ? "dashboard.create" : action })
  })
}

export function createDashboardStore(deps: DashboardDeps) {
  const { writer,idGen } = deps
  return {
    create: (p: Principal, requestId: string, input: { title: string; definition: Definition; origin?: "prompt" | "user_edit" }) =>
      save(deps,p,{ ...input,requestId,id: idGen.next("dash"),create: input.origin ?? "user_edit" }),
    edit: (p: Principal, edit: SaveInput) => save(deps,p,edit),
    async get(p: Principal,id: string) {
      const ws = toWorkspaceScope(p,"dashboard").workspaceId
      const view = writer.readOnly(db => decode(current(db,ws,id)))
      const tiles = await Promise.all(view.definition.widgets.map(async w => {
        const ref = writer.readOnly(db => db.prepare(`select t.pinned_item_version_id as version from dashboard_tile t
          join item_version iv on iv.workspace_id=t.workspace_id and iv.id=t.pinned_item_version_id and iv.item_id=t.binding_id
          join document_version v on v.workspace_id=iv.workspace_id and v.id=iv.document_version_id
          join document d on d.workspace_id=v.workspace_id and d.id=v.document_id
          where t.workspace_id=? and t.dashboard_version_id=? and t.tile_id=? and d.deleted_at is null and iv.acl_scope='workspace'`).get(ws,view.versionId,w.id)) as { version: Id<"itv"> } | undefined
        return ref ? render(deps,p,{ w,versionId: ref.version }) : { id: w.id, inaccessible: true }
      }))
      return { ...view,tiles }
    },
    list(p: Principal,limit: number,cursor?: string) {
      const ws = toWorkspaceScope(p,"dashboard").workspaceId
      const rows = writer.readOnly(db => db.prepare(currentSelect + " and d.id>? order by d.id limit ?").all(ws,cursor ?? "",limit+1)) as DashboardRow[]
      const data = rows.slice(0,limit).map(({ id,title,versionId,versionNo }) => ({ id,title,versionId,versionNo }))
      const hasMore = rows.length > limit
      return { data,page: { hasMore,nextCursor: hasMore ? data.at(-1)?.id ?? null : null } }
    },
    versions(p: Principal,id: string) {
      const ws = toWorkspaceScope(p,"dashboard").workspaceId
      return writer.readOnly(db => {
        current(db,ws,id)
        return { data: db.prepare("select id,version_no as versionNo,origin,created_at as createdAt from dashboard_version where workspace_id=? and dashboard_id=? order by version_no desc").all(ws,id) as { id: string; versionNo: number; origin: string; createdAt: string }[] }
      })
    },
    remove(p: Principal,id: string,requestId: string) {
      const ws = toWorkspaceScope(p,requestId).workspaceId
      return writer.unitOfWork(async db => {
        current(db,ws,id)
        db.prepare("update dashboard set deleted_at=? where workspace_id=? and id=?").run(deps.clock.now().toISOString(),ws,id)
        return finishWrite(db,deps,{ p,requestId, id,body: {id},status: 200,action: "dashboard.delete" })
      })
    },
  }
}
