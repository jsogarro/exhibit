import type { MutationSample } from "./jobs"

export const mutationSamples: readonly MutationSample[] = [
  {
    operationId: "createAsk", method: "POST", path: "/v1/asks",
    prepare: () => Promise.resolve({ urlPath: "/v1/asks", body: { question: "What does the table show?" } }),
  },
  {
    operationId: "deleteAsk", method: "DELETE", path: "/v1/asks/{id}",
    prepare: async ({ store, workspaceId, userId }) => {
      const id = "ask_01ARZ3NDEKTSV4RRFFQ69G5FAA"
      await store.writer.write((db) => db.prepare(`insert into ask
        (workspace_id,id,created_by,principal_json,question,state,created_at) values (?,?,?,'{}','Revenue?','queued',?)`)
        .run(workspaceId,id,userId,"2026-12-28T00:00:00Z"))
      return { urlPath: `/v1/asks/${id}` }
    },
  },
]
