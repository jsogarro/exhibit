import type { Id } from "../../../../core/domain/ids"
import { assertNoBannedStrings, type SeedContext } from "../base/seed"

export interface SeedDocOptions {
  readonly sourceId: Id<"src">
  readonly locator: string
  readonly title: string
  readonly versionState: "received" | "queued" | "extracting" | "staged" | "published" | "failed" | "rejected"
  readonly pageCount?: number
  readonly pdfSha256?: string
  readonly publishBlockersJson?: string | null
  readonly budgetMicros?: number | null
  readonly inboxState?: "needs_approval" | "queued" | "ingesting" | "ready" | "failed" | "rejected"
  readonly estimateJson?: string | null
  readonly indexState?: { readonly keyword: "pending" | "ready"; readonly vector: "pending" | "ready" }
  readonly skippedPageNo?: number
  readonly includeSupersededVersion?: boolean
}

export function ensureUploadSource(ctx: SeedContext): Id<"src"> {
  const existing = ctx.db
    .prepare("select id from source where workspace_id = ? and name = ?")
    .get(ctx.workspaceId, "sources-uploads") as { readonly id: Id<"src"> } | undefined
  if (existing) return existing.id
  const sourceId = ctx.idGen.next("src")
  ctx.db
    .prepare(
      "insert into source (workspace_id, id, kind, name, config_json, state, created_by, created_at) values (?, ?, 'upload', ?, '{}', 'active', ?, ?)",
    )
    .run(ctx.workspaceId, sourceId, "sources-uploads", ctx.userId, ctx.nowIso)
  return sourceId
}

function insertBlob(ctx: SeedContext, sha256: string): void {
  ctx.db
    .prepare(
      "insert or ignore into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 2048, 'application/pdf', ?, ?)",
    )
    .run(ctx.workspaceId, sha256, `blobs/${sha256}.pdf`, ctx.nowIso)
}

function nextPublishSeq(ctx: SeedContext): number {
  const row = ctx.db
    .prepare("select coalesce(max(publish_seq), 0) + 1 as s from document_version where workspace_id = ?")
    .get(ctx.workspaceId) as { readonly s: number }
  return row.s
}

function insertVersionRows(
  ctx: SeedContext,
  opts: SeedDocOptions,
  ids: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly pdfSha: string },
): void {
  const { db, workspaceId, userId, nowIso, idGen } = ctx
  const pageCount = opts.pageCount ?? 12
  let versionNo = 1

  if (opts.includeSupersededVersion) {
    const oldVerId = idGen.next("dv")
    const oldSha = `sha256-${oldVerId}`
    insertBlob(ctx, oldSha)
    db.prepare(
      `insert into document_version (
         workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count,
         state, publish_seq, created_by, created_at, published_at, superseded_at
       ) values (?, ?, ?, 1, ?, 2048, ?, 'superseded', ?, ?, ?, ?, ?)`,
    ).run(workspaceId, oldVerId, ids.documentId, oldSha, pageCount, nextPublishSeq(ctx), userId, nowIso, nowIso, nowIso)
    versionNo = 2
  }

  insertBlob(ctx, ids.pdfSha)
  const isPublished = opts.versionState === "published"
  const defaultBudgetMicros = opts.versionState === "received" || opts.versionState === "rejected" ? null : 2_000_000
  db.prepare(
    `insert into document_version (
       workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count,
       state, publish_seq, publish_blockers_json, budget_micros, created_by, created_at, published_at
     ) values (?, ?, ?, ?, ?, 2048, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workspaceId, ids.versionId, ids.documentId, versionNo, ids.pdfSha, pageCount, opts.versionState,
    isPublished ? nextPublishSeq(ctx) : null, opts.publishBlockersJson ?? null,
    opts.budgetMicros === undefined ? defaultBudgetMicros : opts.budgetMicros, userId, nowIso, isPublished ? nowIso : null,
  )
}

function insertDocExtras(
  ctx: SeedContext,
  opts: SeedDocOptions,
  ids: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly pdfSha: string },
): void {
  const { db, workspaceId, nowIso, idGen } = ctx
  if (opts.versionState === "published") {
    db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(
      ids.versionId, workspaceId, ids.documentId,
    )
    db.prepare(
      "insert into page (workspace_id, document_version_id, page_no, rotation, has_text, status, items_dropped, warnings_json) values (?, ?, 1, 0, 1, 'ok', 0, '[]')",
    ).run(workspaceId, ids.versionId)
  }
  if (opts.skippedPageNo !== undefined) {
    db.prepare(
      "insert into page (workspace_id, document_version_id, page_no, rotation, has_text, status, items_dropped, warnings_json) values (?, ?, ?, 0, 0, 'refused', 0, '[]')",
    ).run(workspaceId, ids.versionId, opts.skippedPageNo)
  }
  if (opts.indexState) {
    db.prepare(
      `insert into index_state (
         workspace_id, document_version_id, index_name, generation,
         keyword_state, vector_state, image_state, indexed_docs, updated_at
       ) values (?, ?, 'default', 1, ?, ?, 'disabled', 1, ?)`,
    ).run(workspaceId, ids.versionId, opts.indexState.keyword, opts.indexState.vector, nowIso)
  }
  if (opts.inboxState) {
    const inboxId = idGen.next("up")
    db.prepare(
      `insert into inbox_item (
         workspace_id, id, source_id, locator, filename, size_bytes, declared_bytes,
         sha256, declared_sha256, state, document_id, document_version_id, estimate_json,
         created_at, updated_at
       ) values (?, ?, ?, ?, ?, 2048, 2048, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      workspaceId, inboxId, opts.sourceId, opts.locator, opts.locator.split("/").pop() ?? opts.locator,
      ids.pdfSha, ids.pdfSha, opts.inboxState, ids.documentId, ids.versionId, opts.estimateJson ?? null,
      nowIso, nowIso,
    )
  }
}

export function insertSourcesDocument(
  ctx: SeedContext,
  opts: SeedDocOptions,
): { readonly documentId: Id<"doc">; readonly versionId: Id<"dv"> } {
  assertNoBannedStrings(opts.title, [opts.title, opts.locator])
  const { db, workspaceId, userId, nowIso, idGen } = ctx
  const documentId = idGen.next("doc")
  const versionId = idGen.next("dv")
  const pdfSha = opts.pdfSha256 ?? `sha256-${versionId}`

  db.prepare(
    `insert into document (
       workspace_id, id, source_id, locator, title, metadata_source, published_version_id, created_by, created_at
     ) values (?, ?, ?, ?, ?, 'user', null, ?, ?)`,
  ).run(workspaceId, documentId, opts.sourceId, opts.locator, opts.title, userId, nowIso)

  insertVersionRows(ctx, opts, { documentId, versionId, pdfSha })
  insertDocExtras(ctx, opts, { documentId, versionId, pdfSha })
  return { documentId, versionId }
}

export function insertFixtureJob(
  ctx: SeedContext,
  params: {
    readonly documentId: Id<"doc">
    readonly versionId: Id<"dv">
    readonly state: "queued" | "succeeded"
    readonly key: string
    readonly events?: readonly { readonly stage: string; readonly detail: Record<string, unknown> }[]
  },
): Id<"job"> {
  const { db, workspaceId, nowIso, idGen } = ctx
  const jobId = idGen.next("job")
  const metaJson = JSON.stringify({ documentId: params.documentId, versionId: params.versionId })
  db.prepare(
    `insert into job (
       workspace_id, id, type, state, priority, run_after, attempts, max_attempts,
       idempotency_key, payload_json, lease_owner, lease_expires_at, progress_json,
       created_at, updated_at, finished_at
     ) values (?, ?, 'sources.fixture_stream', ?, 0, ?, 0, 1, ?, ?, null, null, ?, ?, ?, ?)`,
  ).run(
    workspaceId, jobId, params.state, nowIso, params.key, metaJson, metaJson, nowIso, nowIso,
    params.state === "succeeded" ? nowIso : null,
  )
  params.events?.forEach((ev, idx) => {
    db.prepare(
      "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, ?, ?, ?, ?)",
    ).run(workspaceId, jobId, idx + 1, nowIso, ev.stage, JSON.stringify(ev.detail))
  })
  return jobId
}
