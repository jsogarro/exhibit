import type { Id } from "../../domain/ids"
import {
  buildAssetHeaders,
  sanitizeDispositionFilename,
  type StreamedAssetResult,
  VALID_ID_RE,
} from "../assets/helpers"
import { type Principal, principalActorId, toWorkspaceScope } from "../local/principal"
import type { DirectExportFormat } from "./direct"
import {
  type ExportRenderDeps,
  type RunExportRenderInput,
  type RunExportRenderResult,
  runExportRenderJob,
} from "./render-job"

export type { RunExportRenderInput, RunExportRenderResult } from "./render-job"
export type ExportState = "ready" | "expired" | "source_deleted"

export interface ExportView {
  readonly id: Id<"exp">; readonly subjectType: "item" | "collection"; readonly subjectId: Id<"itm"|"col">
  readonly format: DirectExportFormat | "zip"; readonly state: ExportState
  readonly jobId: Id<"job"> | null; readonly assetId: Id<"ast"> | null
  readonly downloadUrl: string | null; readonly createdAt: string
}

export interface CreateExportResult {
  readonly export: ExportView
  readonly job: { readonly id: Id<"job">; readonly type: "export.render"; readonly state: "queued" }
}

export type CreateExportInput = {
  readonly subjectType: "item"
  readonly subjectId: Id<"itm">
  readonly format: DirectExportFormat
  readonly view?: "crop"
} | {readonly subjectType:"collection"; readonly subjectId:Id<"col">; readonly format:"zip"; readonly view?:never}

export interface ExportsService {
  createExport(principal: Principal, input: CreateExportInput, ctx: { readonly requestId: string }): Promise<CreateExportResult | null>
  getExport(principal: Principal, exportId: string): Promise<ExportView | null>
  downloadExport(principal: Principal, exportId: string): Promise<StreamedAssetResult | null>
  runRenderJob(input: RunExportRenderInput): Promise<RunExportRenderResult>
}

interface RawExportRow {
  readonly id: Id<"exp">; readonly subject_id: ExportView["subjectId"]; readonly subject_type: ExportView["subjectType"]; readonly format: ExportView["format"]; readonly state: ExportState
  readonly job_id: Id<"job"> | null; readonly asset_id: Id<"ast"> | null; readonly created_at: string; readonly item_deleted_at: string | null
}

function toExportView(row: RawExportRow): ExportView {
  return {
    id: row.id, subjectType: row.subject_type, subjectId: row.subject_id, format: row.format, state: row.state,
    jobId: row.job_id, assetId: row.asset_id,
    downloadUrl: row.state === "ready" && row.asset_id !== null ? `/v1/exports/${row.id}/download` : null,
    createdAt: row.created_at,
  }
}

async function resolveCreatorId(deps: ExportRenderDeps, principal: Principal): Promise<Id<"usr">> {
  if (principal.kind === "user") return principal.userId
  if (principal.kind === "system") return principal.actAs.userId
  return (await deps.getLocalPrincipal()).userId
}

async function insertExportAndJob(deps: ExportRenderDeps, opts: {
  readonly principal: Principal
  readonly input: CreateExportInput
  readonly requestId: string
  readonly exportId: Id<"exp">
  readonly jobId: Id<"job">
  readonly nowIso: string
}): Promise<void> {
  const { principal, input, requestId, exportId, jobId, nowIso } = opts
  const scope = toWorkspaceScope(principal, requestId)
  const actorId = principalActorId(principal)
  const createdBy = await resolveCreatorId(deps, principal)
  await deps.writer.write((db) => {
    db.prepare(
      `insert into job (workspace_id, id, type, state, priority, run_after, max_attempts, idempotency_key, payload_json, created_at, updated_at)
       values (?, ?, 'export.render', 'queued', 10, ?, 5, ?, ?, ?, ?)`,
    ).run(scope.workspaceId, jobId, nowIso, `export.render:${exportId}`, JSON.stringify({ exportId, subjectType: input.subjectType, subjectId: input.subjectId, format: input.format, view: input.view ?? "crop" }), nowIso, nowIso)
    db.prepare(
      `insert into export (workspace_id, id, subject_type, subject_id, format, state, job_id, asset_id, created_by, created_at)
       values (?, ?, ?, ?, ?, 'ready', ?, null, ?, ?)`,
    ).run(scope.workspaceId, exportId, input.subjectType, input.subjectId, input.format, jobId, createdBy, nowIso)
    const nextSeq = (db.prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?").get(scope.workspaceId) as { readonly s: number }).s
    db.prepare(
      `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
       values (?, ?, ?, ?, ?, ?, 'export.create', 'export', ?, 'ok', ?, ?)`,
    ).run(scope.workspaceId, nextSeq, deps.idGen.next("aud"), nowIso, scope.actor.kind, actorId, exportId, requestId, JSON.stringify({ exportId, jobId, subjectId: input.subjectId }))
  })
}

async function createExportOp(
  deps: ExportRenderDeps,
  opts: { readonly principal: Principal; readonly input: CreateExportInput; readonly requestId: string },
): Promise<CreateExportResult | null> {
  const { principal, input, requestId } = opts
  if (!VALID_ID_RE.test(input.subjectId)) return null
  const scope = toWorkspaceScope(principal, requestId)
  const live = deps.writer.readOnly((db) =>
    input.subjectType === "collection" ? db.prepare("select id from collection where workspace_id=? and id=? and deleted_at is null").get(scope.workspaceId,input.subjectId) :
    db.prepare(
      `select iv.item_id from item_version iv
       join document_version dv on dv.workspace_id = iv.workspace_id and dv.id = iv.document_version_id
       join document d on d.workspace_id = dv.workspace_id and d.id = dv.document_id
       where iv.workspace_id = ? and iv.item_id = ? and iv.status = 'live' and d.deleted_at is null limit 1`,
    ).get(scope.workspaceId, input.subjectId),
  )
  if (!live) return null
  const exportId = deps.idGen.next("exp")
  const jobId = deps.idGen.next("job")
  const nowIso = deps.clock.now().toISOString()
  await insertExportAndJob(deps, { principal, input, requestId, exportId, jobId, nowIso })
  return {
    export: { id: exportId, subjectType: input.subjectType, subjectId: input.subjectId, format: input.format, state: "ready", jobId, assetId: null, downloadUrl: null, createdAt: nowIso },
    job: { id: jobId, type: "export.render", state: "queued" },
  }
}

const bundleVisible = `not exists (select 1 from json_each(e.source_documents_json) s
  left join document doc on doc.workspace_id=e.workspace_id and doc.id=s.value where doc.id is null or doc.deleted_at is not null)`

function getExportOp(deps: ExportRenderDeps, principal: Principal, exportId: string): ExportView | null {
  if (!VALID_ID_RE.test(exportId)) return null
  const scope = toWorkspaceScope(principal, "get-export")
  const row = deps.writer.readOnly((db) =>
    db.prepare(
      `select e.id, e.subject_type, e.subject_id, e.format, e.state, e.job_id, e.asset_id, e.created_at, d.deleted_at as item_deleted_at
       from export e
       left join item i on i.workspace_id = e.workspace_id and i.id = e.subject_id and e.subject_type = 'item'
       left join document d on d.workspace_id = i.workspace_id and d.id = i.document_id
       where e.workspace_id = ? and e.id = ? and ${bundleVisible}`,
    ).get(scope.workspaceId, exportId) as RawExportRow | undefined,
  )
  return row && row.state !== "source_deleted" && row.item_deleted_at === null ? toExportView(row) : null
}

async function downloadExportOp(deps: ExportRenderDeps, principal: Principal, exportId: string): Promise<StreamedAssetResult | null> {
  if (!VALID_ID_RE.test(exportId)) return null
  const scope = toWorkspaceScope(principal, "download-export")
  const row = deps.writer.readOnly((db) =>
    db.prepare(
      `select e.id, e.format, e.state, e.asset_id, a.sha256, a.mime, b.size_bytes, d.deleted_at as item_deleted_at
       from export e
       left join asset a on a.workspace_id = e.workspace_id and a.id = e.asset_id
       left join blob b on b.workspace_id = a.workspace_id and b.sha256 = a.sha256
       left join item i on i.workspace_id = e.workspace_id and i.id = e.subject_id and e.subject_type = 'item'
       left join document d on d.workspace_id = i.workspace_id and d.id = i.document_id
       where e.workspace_id = ? and e.id = ? and ${bundleVisible}`,
    ).get(scope.workspaceId, exportId) as { id: Id<"exp">; format: DirectExportFormat; state: ExportState; asset_id: Id<"ast"> | null; sha256: string | null; mime: string | null; size_bytes: number | null; item_deleted_at: string | null } | undefined,
  )
  if (row?.state !== "ready" || row.item_deleted_at !== null || !row.asset_id || !row.sha256 || !row.mime || row.size_bytes === null) {
    return null
  }
  const stream = await deps.blobs.get(scope, { workspaceId: scope.workspaceId, sha256: row.sha256, sizeBytes: row.size_bytes, mime: row.mime })
  return {
    status: 200,
    body: stream,
    headers: buildAssetHeaders({ mime: row.mime, sha256: row.sha256, filename: sanitizeDispositionFilename(`${row.id}.${row.format}`), download: true, totalBytes: row.size_bytes }),
  }
}

export function createExportsService(deps: ExportRenderDeps): ExportsService {
  return {
    createExport: (principal, input, ctx) => createExportOp(deps, { principal, input, requestId: ctx.requestId }),
    getExport: (principal, exportId) => Promise.resolve(getExportOp(deps, principal, exportId)),
    downloadExport: (principal, exportId) => downloadExportOp(deps, principal, exportId),
    runRenderJob: (input) => runExportRenderJob(deps, input),
  }
}
