import type { Id } from "../../../../core/domain/ids"
import type { MutationSample, MutationSampleContext } from "./jobs"

const FIXED_NOW = "2026-12-24T12:00:00.000Z"

async function seedLiveItem(ctx: MutationSampleContext): Promise<Id<"itm">> {
  const srcId = "src_01ARZ3NDEKTSV4RRFFQ69M1301" as Id<"src">
  const docId = "doc_01ARZ3NDEKTSV4RRFFQ69M1301" as Id<"doc">
  const dvId = "dv_01ARZ3NDEKTSV4RRFFQ69M1301" as Id<"dv">
  const itemId = "itm_01ARZ3NDEKTSV4RRFFQ69M1301" as Id<"itm">
  const itvId = "itv_01ARZ3NDEKTSV4RRFFQ69M1301" as Id<"itv">
  const pdfSha = "a".repeat(64)

  await ctx.store.writer.write((db) => {
    db.prepare(
      "insert or ignore into source (workspace_id, id, kind, name, config_json, created_by, created_at) values (?, ?, 'upload', 'Uploads', '{}', ?, ?)",
    ).run(ctx.workspaceId, srcId, ctx.userId, FIXED_NOW)
    db.prepare(
      "insert or ignore into blob (workspace_id, sha256, storage_key, size_bytes, mime, created_at) values (?, ?, 'blobs/test/aa', 16, 'application/pdf', ?)",
    ).run(ctx.workspaceId, pdfSha, FIXED_NOW)
    db.prepare(
      "insert or ignore into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'export-sample.pdf', 'Export Sample', ?)",
    ).run(ctx.workspaceId, docId, srcId, FIXED_NOW)
    db.prepare(
      "insert or ignore into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, 16, 1, 'published', ?, ?)",
    ).run(ctx.workspaceId, dvId, docId, pdfSha, FIXED_NOW, FIXED_NOW)
    db.prepare(
      "update document set published_version_id = ? where workspace_id = ? and id = ?",
    ).run(dvId, ctx.workspaceId, docId)
    db.prepare(
      "insert or ignore into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')",
    ).run(ctx.workspaceId, dvId)
    db.prepare(
      "insert or ignore into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'table', ?)",
    ).run(ctx.workspaceId, itemId, docId, FIXED_NOW)
    db.prepare(
      `insert or ignore into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, search_text, extraction_method, extraction_status, provenance_badge, status, created_at)
       values (?, ?, ?, ?, 1, 0, 'table', 'Export Sample Table', 1, 'sum', 'export', 'text_layer', 'complete', 'all_labelled', 'live', ?)`,
    ).run(ctx.workspaceId, itvId, itemId, dvId, FIXED_NOW)
  })

  return itemId
}

export const mutationSamples: readonly MutationSample[] = [
  {
    operationId: "createExport",
    method: "POST",
    path: "/v1/exports",
    prepare: async (ctx) => {
      const itemId = await seedLiveItem(ctx)
      return {
        urlPath: "/v1/exports",
        body: {
          subjectType: "item",
          subjectId: itemId,
          format: "csv",
        },
      }
    },
  },
]
