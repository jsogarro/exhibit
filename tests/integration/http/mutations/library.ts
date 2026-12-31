import { computeDocumentEtag } from "../../../../core/application/deletion/documents"
import { computeUsageLimitsEtag } from "../../../../core/application/usage/limits"
import type { Id } from "../../../../core/domain/ids"
import type { MutationSample, MutationSampleContext } from "./jobs"

const FIXED_NOW = "2026-12-24T12:00:00.000Z"

async function seedDocument(
  ctx: MutationSampleContext,
  suffix: string,
  opts: { readonly deletedAt?: string | null } = {},
): Promise<{ readonly docId: Id<"doc">; readonly etag: string }> {
  const srcId = `src_01ARZ3NDEKTSV4RRFFQ69L${suffix}` as Id<"src">
  const docId = `doc_01ARZ3NDEKTSV4RRFFQ69L${suffix}` as Id<"doc">
  const locator = `lib-${suffix}.pdf`
  const title = `Library ${suffix}`
  await ctx.store.writer.write((db) => {
    db.prepare(
      "insert or ignore into source (workspace_id, id, kind, name, config_json, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?, ?)",
    ).run(ctx.workspaceId, srcId, ctx.userId, FIXED_NOW)
    db.prepare(
      "insert into document (workspace_id, id, source_id, locator, title, created_at, deleted_at) values (?, ?, ?, ?, ?, ?, ?)",
    ).run(ctx.workspaceId, docId, srcId, locator, title, FIXED_NOW, opts.deletedAt ?? null)
  })
  const etag = computeDocumentEtag({
    id: docId,
    source_id: srcId,
    locator,
    title,
    publisher_id: null,
    series_id: null,
    edition_id: null,
    published_version_id: null,
    created_at: FIXED_NOW,
    deleted_at: opts.deletedAt ?? null,
  })
  return { docId, etag }
}

export const mutationSamples: readonly (MutationSample & {
  readonly prepare: (ctx: MutationSampleContext) => Promise<{
    readonly urlPath: string
    readonly body?: unknown
    readonly headers?: Readonly<Record<string, string>>
  }>
})[] = [
  {
    operationId: "updateDocument",
    method: "PATCH",
    path: "/v1/documents/{id}",
    prepare: async (ctx) => {
      const { docId, etag } = await seedDocument(ctx, "UP01")
      return {
        urlPath: `/v1/documents/${docId}`,
        body: { title: "Updated Library Title" },
        headers: { "if-match": etag },
      }
    },
  },
  {
    operationId: "deleteDocument",
    method: "DELETE",
    path: "/v1/documents/{id}",
    prepare: async (ctx) => {
      const { docId } = await seedDocument(ctx, "DL01")
      return { urlPath: `/v1/documents/${docId}` }
    },
  },
  {
    operationId: "restoreDocument",
    method: "POST",
    path: "/v1/documents/{id}:restore",
    prepare: async (ctx) => {
      const { docId } = await seedDocument(ctx, "RS01", { deletedAt: FIXED_NOW })
      return { urlPath: `/v1/documents/${docId}:restore` }
    },
  },
  {
    operationId: "putUsageLimits",
    method: "PUT",
    path: "/v1/usage/limits",
    prepare: (ctx) => {
      const etag = computeUsageLimitsEtag([])
      return Promise.resolve({
        urlPath: "/v1/usage/limits",
        body: {
          limits: [
            {
              scope: "workspace",
              scopeId: ctx.workspaceId,
              period: "day",
              limitMicros: 500_000,
              mode: "warn",
            },
          ],
        },
        headers: { "if-match": etag },
      })
    },
  },
]
