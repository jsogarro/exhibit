import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import { generateValidPdf } from "../../../fixtures/pdf-gen"
import type { MutationSample, MutationSampleContext } from "./jobs"

const FIXED_NOW = "2026-12-24T12:00:00.000Z"

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function getDataRoot(ctx: MutationSampleContext): string {
  const dbFile = ctx.store.writer.readOnly((db) => db.name)
  return path.dirname(dbFile)
}

async function seedUploadSource(ctx: MutationSampleContext): Promise<string> {
  return ctx.store.writer.write((db) => {
    const existing = db
      .prepare("select id from source where workspace_id = ? and kind = 'upload' limit 1")
      .get(ctx.workspaceId) as { id: string } | undefined
    if (existing) return existing.id
    const srcId = `src_01ARZ3NDEKTSV4RRFFQ69G5F${String(Math.floor(Math.random() * 90 + 10))}`
    const nowIso = FIXED_NOW
    db.prepare(
      `insert into source (workspace_id, id, kind, name, config_json, created_by, created_at)
       values (?, ?, 'upload', 'Uploads', '{}', ?, ?)`,
    ).run(ctx.workspaceId, srcId, ctx.userId, nowIso)
    return srcId
  })
}

async function seedReceivingInboxItem(
  ctx: MutationSampleContext,
  suffix: string,
  pdf: Uint8Array,
): Promise<string> {
  const srcId = await seedUploadSource(ctx)
  const upId = `up_01ARZ3NDEKTSV4RRFFQ69G5${suffix}`
  const nowIso = FIXED_NOW
  await ctx.store.writer.write((db) => {
    db.prepare(
      `insert into inbox_item (
         workspace_id, id, source_id, locator, filename,
         declared_bytes, declared_sha256, state, expires_at, created_at, updated_at
       ) values (?, ?, ?, ?, ?, ?, ?, 'receiving', '2026-12-25T12:00:00.000Z', ?, ?)`,
    ).run(
      ctx.workspaceId,
      upId,
      srcId,
      `sample-${suffix}.pdf`,
      `sample-${suffix}.pdf`,
      pdf.byteLength,
      sha256(pdf),
      nowIso,
      nowIso,
    )
  })
  return upId
}

async function seedFolderSource(ctx: MutationSampleContext, suffix: string): Promise<string> {
  const srcId = `src_01ARZ3NDEKTSV4RRFFQ69S${suffix}`
  const nowIso = FIXED_NOW
  await ctx.store.writer.write((db) => {
    db.prepare(
      `insert into source (workspace_id, id, kind, name, config_json, created_by, created_at)
       values (?, ?, 'local_folder', ?, ?, ?, ?)`,
    ).run(
      ctx.workspaceId,
      srcId,
      `Sample Folder ${suffix}`,
      JSON.stringify({ rootPath: getDataRoot(ctx), pollMinutes: 15 }),
      ctx.userId,
      nowIso,
    )
  })
  return srcId
}

export const mutationSamples: readonly (MutationSample & {
  readonly prepare: (ctx: MutationSampleContext) => Promise<{
    readonly urlPath: string
    readonly body?: unknown
    readonly rawBody?: Uint8Array
    readonly contentType?: string
  }>
})[] = [
  {
    operationId: "createUpload",
    method: "POST",
    path: "/v1/uploads",
    prepare: () => {
      const pdf = generateValidPdf({ pages: 1, text: "Audit createUpload" })
      return Promise.resolve({
        urlPath: "/v1/uploads",
        body: {
          filename: "audit-create.pdf",
          bytes: pdf.byteLength,
          sha256: sha256(pdf),
          contentType: "application/pdf",
        },
      })
    },
  },
  {
    operationId: "uploadContent",
    method: "PUT",
    path: "/v1/uploads/{id}/content",
    prepare: async (ctx) => {
      const pdf = generateValidPdf({ pages: 1, text: "Audit uploadContent" })
      const upId = await seedReceivingInboxItem(ctx, "A01", pdf)
      return {
        urlPath: `/v1/uploads/${upId}/content`,
        rawBody: pdf,
        contentType: "application/pdf",
      }
    },
  },
  {
    operationId: "completeUpload",
    method: "POST",
    path: "/v1/uploads/{id}/complete",
    prepare: async (ctx) => {
      const pdf = generateValidPdf({ pages: 1, text: "Audit completeUpload unique" })
      const hash = sha256(pdf)
      const srcId = await seedUploadSource(ctx)
      const upId = "up_01ARZ3NDEKTSV4RRFFQ69G5A02"
      const nowIso = FIXED_NOW
      const inboxPath = path.join(getDataRoot(ctx), "inbox", upId)
      mkdirSync(path.dirname(inboxPath), { recursive: true })
      writeFileSync(inboxPath, pdf)
      await ctx.store.writer.write((db) => {
        db.prepare(
          `insert into inbox_item (
             workspace_id, id, source_id, locator, filename,
             size_bytes, declared_bytes, sha256, declared_sha256, state, expires_at, created_at, updated_at
           ) values (?, ?, ?, 'audit-comp.pdf', 'audit-comp.pdf', ?, ?, ?, ?, 'hashing', '2026-12-25T12:00:00.000Z', ?, ?)`,
        ).run(ctx.workspaceId, upId, srcId, pdf.byteLength, pdf.byteLength, hash, hash, nowIso, nowIso)
      })
      return { urlPath: `/v1/uploads/${upId}/complete`, body: {} }
    },
  },
  {
    operationId: "createSource",
    method: "POST",
    path: "/v1/sources",
    prepare: (ctx) =>
      Promise.resolve({
        urlPath: "/v1/sources",
        body: { kind: "local_folder", name: "Audit Folder", rootPath: getDataRoot(ctx) },
      }),
  },
  {
    operationId: "updateSource",
    method: "PATCH",
    path: "/v1/sources/{id}",
    prepare: async (ctx) => {
      const srcId = await seedFolderSource(ctx, "UPD1")
      return { urlPath: `/v1/sources/${srcId}`, body: { name: "Renamed Folder" } }
    },
  },
  {
    operationId: "deleteSource",
    method: "DELETE",
    path: "/v1/sources/{id}",
    prepare: async (ctx) => {
      const srcId = await seedFolderSource(ctx, "DEL1")
      return { urlPath: `/v1/sources/${srcId}` }
    },
  },
  {
    operationId: "syncSource",
    method: "POST",
    path: "/v1/sources/{id}/sync",
    prepare: async (ctx) => {
      const srcId = await seedFolderSource(ctx, "SNC1")
      return { urlPath: `/v1/sources/${srcId}/sync`, body: {} }
    },
  },
  {
    operationId: "approveDocumentVersion",
    method: "POST",
    path: "/v1/documents/{id}/versions/{vid}/start",
    prepare: async (ctx) => {
      const srcId = await seedUploadSource(ctx)
      const docId = "doc_01ARZ3NDEKTSV4RRFFQ69G5AP1"
      const dvId = "dv_01ARZ3NDEKTSV4RRFFQ69G5AP1"
      const upId = "up_01ARZ3NDEKTSV4RRFFQ69G5AP1"
      const hash = "e".repeat(64)
      const nowIso = FIXED_NOW
      await ctx.store.writer.write((db) => {
        db.prepare(
          "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 500, 'application/pdf', 'blobs/w/ap', ?)",
        ).run(ctx.workspaceId, hash, nowIso)
        db.prepare(
          "insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'approve-sample.pdf', ?)",
        ).run(ctx.workspaceId, docId, srcId, nowIso)
        db.prepare(
          "insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at) values (?, ?, ?, 1, ?, 500, 10, 'received', ?)",
        ).run(ctx.workspaceId, dvId, docId, hash, nowIso)
        db.prepare(
          `insert into inbox_item (workspace_id, id, source_id, locator, filename, state, document_id, document_version_id, estimate_json, created_at, updated_at)
           values (?, ?, ?, 'approve-sample.pdf', 'approve-sample.pdf', 'needs_approval', ?, ?, ?, ?, ?)`,
        ).run(
          ctx.workspaceId,
          upId,
          srcId,
          docId,
          dvId,
          JSON.stringify({ pages: 10, calls: 20, costMicrosLow: 500_000, costMicrosHigh: 3_000_000, lowUsd: 0.5, highUsd: 3.0, densityVersion: "placeholder-v1", placeholder: true }),
          nowIso,
          nowIso,
        )
      })
      return { urlPath: `/v1/documents/${docId}/versions/${dvId}/start` }
    },
  },
]
