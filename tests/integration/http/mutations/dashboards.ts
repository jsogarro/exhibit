import type { MutationSample, MutationSampleContext } from "./jobs"

const definition = { widgets: [] }
const root = "/v1/dashboards"
async function seed({ store,workspaceId,userId }: MutationSampleContext) {
  const id = "dash_" + crypto.randomUUID(), vid = "dbv_" + crypto.randomUUID()
  await store.writer.write(db => {
    db.prepare("insert into dashboard(workspace_id,id,title,owner_id,current_version_id,created_at) values(?,?,'Sample',?,?,?)")
      .run(workspaceId,id,userId,vid,"2026-12-28")
    db.prepare(`insert into dashboard_version(workspace_id,id,dashboard_id,version_no,origin,definition_json,created_by,created_at)
      values(?,?,?,1,'user_edit',?,?,?)`).run(workspaceId,vid,id,JSON.stringify(definition),userId,"2026-12-28")
  })
  return { urlPath: root + "/" + id, vid }
}
export const mutationSamples: readonly MutationSample[] = [
  { operationId: "createDashboard", method: "POST", path: root, prepare: () => Promise.resolve({ urlPath: root,body: { title: "Dashboard",definition } }) },
  { operationId: "generateDashboard", method: "POST", path: root + ":generate", prepare: () => Promise.resolve({ urlPath: root + ":generate",body: { prompt: "Compare editions" } }) },
  { operationId: "editDashboard", method: "PATCH", path: root + "/{id}", prepare: async ctx => {
    const { urlPath,vid } = await seed(ctx)
    return { urlPath,body: { definition },headers: { "if-match": '"' + vid + '"' } }
  } },
  { operationId: "deleteDashboard",method: "DELETE",path: root + "/{id}",prepare: seed },
  { operationId: "restoreDashboardVersion",method: "POST",path: root + "/{id}/versions/{vid}:restore",prepare: async ctx => {
    const { urlPath,vid } = await seed(ctx)
    return { urlPath: urlPath + "/versions/" + vid + ":restore" }
  } },
]
