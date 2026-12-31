import type { MutationSample, MutationSampleContext } from "./jobs"

const FIXED_NOW = "2026-12-24T12:00:00.000Z"

async function seedDocumentVersion(
  ctx: MutationSampleContext,
  suffix: string,
  opts: { readonly state: string; readonly blockers?: string | null },
): Promise<{ readonly docId: string; readonly dvId: string }> {
  const srcId = `src_01ARZ3NDEKTSV4RRFFQ69V${suffix}`
  const docId = `doc_01ARZ3NDEKTSV4RRFFQ69V${suffix}`
  const dvId = `dv_01ARZ3NDEKTSV4RRFFQ69V${suffix}`
  const hash = suffix.toLowerCase().padEnd(64, "a").slice(0, 64)
  await ctx.store.writer.write((db) => {
    db.prepare(
      "insert or ignore into source (workspace_id, id, kind, name, config_json, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?, ?)",
    ).run(ctx.workspaceId, srcId, ctx.userId, FIXED_NOW)
    db.prepare(
      "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 500, 'application/pdf', ?, ?)",
    ).run(ctx.workspaceId, hash, `blobs/w/${suffix}`, FIXED_NOW)
    db.prepare(
      "insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, ?, ?)",
    ).run(ctx.workspaceId, docId, srcId, `ver-${suffix}.pdf`, FIXED_NOW)
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, budget_micros, publish_blockers_json, created_at)
       values (?, ?, ?, 1, ?, 500, 10, ?, ?, ?, ?)`,
    ).run(ctx.workspaceId, dvId, docId, hash, opts.state, opts.state === "staged" && !opts.blockers ? 500_000 : null, opts.blockers ?? null, FIXED_NOW)
  })
  return { docId, dvId }
}

export const mutationSamples: readonly MutationSample[] = [
  {
    operationId: "retryDocumentVersion",
    method: "POST",
    path: "/v1/documents/{id}/versions/{vid}/retry",
    prepare: async (ctx) => {
      const { docId, dvId } = await seedDocumentVersion(ctx, "RT01", { state: "staged" })
      return {
        urlPath: `/v1/documents/${docId}/versions/${dvId}/retry`,
        body: { pages: [1] },
      }
    },
  },
  {
    operationId: "cancelDocumentVersion",
    method: "POST",
    path: "/v1/documents/{id}/versions/{vid}/cancel",
    prepare: async (ctx) => {
      const { docId, dvId } = await seedDocumentVersion(ctx, "CN01", { state: "queued" })
      return {
        urlPath: `/v1/documents/${docId}/versions/${dvId}/cancel`,
      }
    },
  },
  {
    operationId: "reapproveDocumentVersion",
    method: "POST",
    path: "/v1/documents/{id}/versions/{vid}/reapprove",
    prepare: async (ctx) => {
      const { docId, dvId } = await seedDocumentVersion(ctx, "RA01", {
        state: "staged",
        blockers: JSON.stringify([{ code: "budget_exceeded", message: "Budget exceeded" }]),
      })
      return {
        urlPath: `/v1/documents/${docId}/versions/${dvId}/reapprove`,
        body: { budgetMicros: 500_000 },
      }
    },
  },
]
