import type { MutationSample, MutationSampleContext } from "./jobs"

const root = "/v1/collections"
const notes = "/v1/comments"

async function seed(ctx: MutationSampleContext, operation: string) {
  const { store, workspaceId: ws, userId } = ctx
  const id = "col_" + operation
  const entry = "cmb_" + operation
  const note = "cmt_" + operation
  const report = "rpt_" + operation
  const now = "2026-12-01T00:00:00.000Z"
  await store.writer.write((db) => {
    db.prepare(
      "insert into collection (workspace_id,id,name,owner_id,created_at,updated_at) values (?,?,'Board',?,?,?)",
    ).run(ws, id, userId, now, now)
    db.prepare("insert into report (workspace_id,id,title,owner_id,created_at) values (?,?,'Sample',?,?)")
      .run(ws, report, userId, now)
    if (operation === "removeCollectionEntry") {
      db.prepare(
        "insert into collection_member (workspace_id,collection_id,id,member_type,report_id,position,added_by,added_at) values (?,?,?,'report',?,1,?,?)",
      )
        .run(ws, id, entry, report, userId, now)
    }
    if (["updateComment", "resolveComment", "deleteComment"].includes(operation)) {
      db.prepare(
        "insert into comment (workspace_id,id,target_type,target_id,author_id,body,created_at) values (?,?,'collection',?,?,'Draft',?)",
      )
        .run(ws, note, id, userId, now)
    }
  })
  return { id, entry, note, report }
}

function sample(operationId: string, route: { method: string; path: string; body?: unknown }): MutationSample {
  const { method, path, body } = route
  return {
    operationId,
    method,
    path,
    prepare: async (ctx) => {
      const { id, entry, note, report } = await seed(ctx, operationId)
      const urlPath = path.replace("{id}", path.startsWith(root) ? id : note).replace("{entryId}", entry)
      if (operationId === "addCollectionEntry") {
        return {
          urlPath,
          body: { memberType: "report", memberId: report },
        }
      }
      if (operationId === "createComment") {
        return {
          urlPath,
          body: { targetType: "collection", targetId: id, body: "Note" },
        }
      }
      return { urlPath, body, headers: { "if-match": "*" } }
    },
  }
}

export const mutationSamples: readonly MutationSample[] = [
  sample("createCollection", { method: "POST", path: root, body: { name: "New board" } }),
  sample("updateCollection", { method: "PATCH", path: root + "/{id}", body: { name: "Renamed" } }),
  sample("deleteCollection", { method: "DELETE", path: root + "/{id}" }),
  sample("addCollectionEntry", { method: "POST", path: root + "/{id}/entries" }),
  sample("removeCollectionEntry", { method: "DELETE", path: root + "/{id}/entries/{entryId}" }),
  sample("createComment", { method: "POST", path: notes }),
  sample("updateComment", { method: "PATCH", path: notes + "/{id}", body: { body: "Edited" } }),
  sample("resolveComment", { method: "POST", path: notes + "/{id}/resolve" }),
  sample("deleteComment", { method: "DELETE", path: notes + "/{id}" }),
]
