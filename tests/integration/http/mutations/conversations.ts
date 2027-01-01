import { nodeHasher } from "../../../../core/adapters/hash"
import { computeEditionRevision } from "../../../../core/application/chat/editions"
import type { Id } from "../../../../core/domain/ids"
import type { MutationSample, MutationSampleContext } from "./jobs"

const AUDIT_NOW = "2026-12-28T00:00:00Z"

async function seedPublishedPdfForAudit(
  ctx: MutationSampleContext,
  tag: string,
): Promise<{ readonly docId: Id<"doc">; readonly dvId: Id<"dv">; readonly pdfSha: string; readonly contentRevision: string }> {
  const { store, workspaceId } = ctx
  const srcId = `src_01ARZ3NDEKTSV4RRFFQ69G${tag}` as Id<"src">
  const docId = `doc_01ARZ3NDEKTSV4RRFFQ69G${tag}` as Id<"doc">
  const dvId = `dv_01ARZ3NDEKTSV4RRFFQ69G${tag}` as Id<"dv">
  const pdfSha = nodeHasher.sha256(`audit-conv-pdf-${tag}`)
  const contentRevision = await store.writer.write((db) => {
    db.prepare(
      "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 128, 'application/pdf', ?, ?)",
    ).run(workspaceId, pdfSha, pdfSha, AUDIT_NOW)
    db.prepare(
      "insert or ignore into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'Audit Uploads', '{}', ?)",
    ).run(workspaceId, srcId, AUDIT_NOW)
    db.prepare(
      "insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)",
    ).run(workspaceId, docId, srcId, `audit-${tag}.pdf`, `Audit Report ${tag}`, AUDIT_NOW)
    const nextSeq = (
      db.prepare("select coalesce(max(publish_seq), 0) + 1 as seq from document_version where workspace_id = ?").get(workspaceId) as {
        readonly seq: number
      }
    ).seq
    db.prepare(
      `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, publish_seq, created_at, published_at)
       values (?, ?, ?, 1, ?, 128, 1, 'published', ?, ?, ?)`,
    ).run(workspaceId, dvId, docId, pdfSha, nextSeq, AUDIT_NOW, AUDIT_NOW)
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, workspaceId, docId)
    db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(workspaceId, dvId)
    return computeEditionRevision(db, { workspaceId, documentVersionId: dvId, hasher: nodeHasher }) ?? ""
  })
  return { docId, dvId, pdfSha, contentRevision }
}

async function seedConversationForAudit(ctx: MutationSampleContext, tag: string): Promise<{ readonly conversationId: Id<"cnv"> }> {
  const { store, workspaceId, userId } = ctx
  const pdf = await seedPublishedPdfForAudit(ctx, tag)
  const conversationId = `cnv_01ARZ3NDEKTSV4RRFFQ69G${tag}` as Id<"cnv">
  const scopeFp = nodeHasher.sha256(`audit-scope-${tag}`)
  await store.writer.write((db) => {
    db.prepare(
      `insert into conversation (workspace_id, id, owner_id, title, scope_fingerprint, source_count, created_at, updated_at)
       values (?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(workspaceId, conversationId, userId, `Audit Conv ${tag}`, scopeFp, AUDIT_NOW, AUDIT_NOW)
    db.prepare(
      `insert into conversation_source (
         workspace_id, conversation_id, document_id, document_version_id, version_no,
         pdf_digest, manifest_digest, content_revision, pinned_at
       ) values (?, ?, ?, ?, 1, ?, null, ?, ?)`,
    ).run(workspaceId, conversationId, pdf.docId, pdf.dvId, pdf.pdfSha, pdf.contentRevision, AUDIT_NOW)
  })
  return { conversationId }
}

export const mutationSamples: readonly MutationSample[] = [
  {
    operationId: "createConversation",
    method: "POST",
    path: "/v1/conversations",
    prepare: async (ctx) => {
      const { docId, dvId } = await seedPublishedPdfForAudit(ctx, "5C01")
      return {
        urlPath: "/v1/conversations",
        body: { title: "Audit Conversation", sources: [{ documentId: docId, documentVersionId: dvId }] },
      }
    },
  },
  {
    operationId: "appendConversationTurn",
    method: "POST",
    path: "/v1/conversations/{id}/turns",
    prepare: async (ctx) => {
      const { conversationId } = await seedConversationForAudit(ctx, "5C02")
      return {
        urlPath: `/v1/conversations/${conversationId}/turns`,
        body: { question: "What does the audit report say?" },
      }
    },
  },
  {
    operationId: "stopConversation",
    method: "POST",
    path: "/v1/conversations/{id}/stop",
    prepare: async (ctx) => {
      const { conversationId } = await seedConversationForAudit(ctx, "5C03")
      const askId = "ask_01ARZ3NDEKTSV4RRFFQ69G5C03"
      const jobId = "job_01ARZ3NDEKTSV4RRFFQ69G5C03"
      const turnId = "trn_01ARZ3NDEKTSV4RRFFQ69G5C03"
      await ctx.store.writer.write((db) => {
        db.prepare(
          `insert into ask (workspace_id, id, created_by, principal_json, question, state, created_at)
           values (?, ?, ?, '{}', 'Stop sample?', 'queued', ?)`,
        ).run(ctx.workspaceId, askId, ctx.userId, AUDIT_NOW)
        db.prepare(
          `insert into job (workspace_id, id, type, state, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
           values (?, ?, 'ask.run', 'queued', ?, 1, ?, ?, ?, ?)`,
        ).run(ctx.workspaceId, jobId, AUDIT_NOW, askId, JSON.stringify({ askId, conversationId, turnId, stream: false }), AUDIT_NOW, AUDIT_NOW)
        db.prepare(
          `insert into conversation_turn (
             workspace_id, id, conversation_id, owner_id, seq, question, state, ask_id, job_id,
             destination_fingerprint, route_table_version, created_at
           ) values (?, ?, ?, ?, 1, 'Stop sample?', 'queued', ?, ?, 'fp', 'tv', ?)`,
        ).run(ctx.workspaceId, turnId, conversationId, ctx.userId, askId, jobId, AUDIT_NOW)
      })
      return { urlPath: `/v1/conversations/${conversationId}/stop` }
    },
  },
  {
    operationId: "deleteConversation",
    method: "DELETE",
    path: "/v1/conversations/{id}",
    prepare: async (ctx) => {
      const { conversationId } = await seedConversationForAudit(ctx, "5C04")
      return { urlPath: `/v1/conversations/${conversationId}` }
    },
  },
]
