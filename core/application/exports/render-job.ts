import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { readStreamToBuffer } from "../assets/helpers"
import type { SqlWriterLike } from "../deletion/types"
import { type LocalUserPrincipal, type Principal, toWorkspaceScope } from "../local/principal"
import type { BlobStore } from "../ports/blob"
import { LeaseLostError, type LeaseStore } from "../ports/lease"
import type { DirectExportFormat, DirectExportService } from "./direct"
import { renderCollectionZip } from "./zip"

export interface RunExportRenderInput {
  readonly workspaceId: Id<"ws">
  readonly exportId: Id<"exp">
  readonly ownerId: string
}

export interface RunExportRenderResult {
  readonly exportId: Id<"exp">
  readonly assetId: Id<"ast"> | null
  readonly sha256: string | null
  readonly skippedReason?: "not_found" | "not_ready" | "source_unavailable"
}

export interface ExportRenderDeps {
  readonly writer: SqlWriterLike
  readonly blobs: BlobStore
  readonly leases: LeaseStore
  readonly clock: Clock
  readonly idGen: IdGen
  readonly directExport: DirectExportService
  readonly leaseTtlMs: number
  readonly getLocalPrincipal: () => Promise<LocalUserPrincipal>
}

interface RawRenderTarget {
  readonly id: Id<"exp">
  readonly subject_id: Id<"itm">
  readonly format: DirectExportFormat | "zip"
  readonly state: "ready" | "expired" | "source_deleted"
  readonly document_version_id: Id<"dv"> | null
}

function mimeForFormat(format: RawRenderTarget["format"]): string {
  if (format === "zip") return "application/zip"
  if (format === "png") return "image/png"
  if (format === "tsv") return "text/tab-separated-values"
  return "text/csv"
}

async function bodyToBytes(body: Uint8Array | ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return body instanceof Uint8Array ? body : new Uint8Array(await readStreamToBuffer(body))
}

function loadRenderTarget(writer: SqlWriterLike, input: RunExportRenderInput): RawRenderTarget | undefined {
  return writer.readOnly((db) =>
    db
      .prepare(
        `select e.id, e.subject_id, e.format, e.state, iv.document_version_id
         from export e
         left join item_version iv on iv.workspace_id = e.workspace_id and iv.item_id = e.subject_id and iv.status = 'live'
         where e.workspace_id = ? and e.id = ?`,
      )
      .get(input.workspaceId, input.exportId) as RawRenderTarget | undefined,
  )
}

async function persistRenderedAsset(deps: ExportRenderDeps, opts: {
  readonly input: RunExportRenderInput
  readonly target: RawRenderTarget
  readonly bytes: Uint8Array
  readonly principal: Principal
  readonly sourceDocuments?: readonly string[]
}): Promise<RunExportRenderResult> {
  const mime = mimeForFormat(opts.target.format)
  const scope = toWorkspaceScope(opts.principal, `export-render:${opts.input.exportId}`)
  const lease = await deps.leases.acquire("blobs", opts.input.ownerId, deps.leaseTtlMs)
  if (!lease) throw new LeaseLostError("blobs", 0)
  try {
    if (opts.target.format === "zip") {
      const previous = deps.writer.readOnly(db => db.prepare(`select a.id as assetId,a.sha256 from export e
        join asset a on a.workspace_id=e.workspace_id and a.id=e.asset_id
        where e.workspace_id=? and e.id=? and e.state='ready'`).get(opts.input.workspaceId,opts.input.exportId)) as
        {assetId:Id<"ast">;sha256:string}|undefined
      if (previous) return {exportId:opts.input.exportId,...previous}
    }
    const ref = await deps.blobs.put(scope, lease, opts.bytes, { mime, maxBytes: 50 * 1024 * 1024 })
    const assetId = deps.idGen.next("ast")
    const nowIso = deps.clock.now().toISOString()
    await deps.writer.write((db) => {
      const leaseRow = db.prepare("select epoch from lease where name = 'blobs'").get() as { readonly epoch: number } | undefined
      if (leaseRow?.epoch !== lease.epoch) throw new LeaseLostError("blobs", lease.epoch)
      const sources = JSON.stringify(opts.sourceDocuments ?? [])
      const missing = db.prepare(`select 1 from json_each(?) s left join document d on d.workspace_id=? and d.id=s.value
        where d.id is null or d.deleted_at is not null limit 1`).get(sources,opts.input.workspaceId)
      if (missing) throw new Error("Export source is no longer available")
      db.prepare(
        `insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, created_at)
         values (?, ?, ?, 'export', ?, ?, ?)`,
      ).run(opts.input.workspaceId, assetId, opts.target.document_version_id, ref.sha256, mime, nowIso)
      db.prepare("update export set asset_id = ?, source_documents_json=? where workspace_id = ? and id = ? and state = 'ready'")
        .run(assetId, sources, opts.input.workspaceId, opts.input.exportId)
    })
    return { exportId: opts.input.exportId, assetId, sha256: ref.sha256 }
  } finally {
    await deps.leases.release(lease.name, lease.ownerId, lease.epoch)
  }
}

export async function runExportRenderJob(
  deps: ExportRenderDeps,
  input: RunExportRenderInput,
): Promise<RunExportRenderResult> {
  const target = loadRenderTarget(deps.writer, input)
  if (!target) return { exportId: input.exportId, assetId: null, sha256: null, skippedReason: "not_found" }
  if (target.state !== "ready") return { exportId: input.exportId, assetId: null, sha256: null, skippedReason: "not_ready" }

  const local = await deps.getLocalPrincipal()
  const actPrincipal: Principal = { ...local, workspaceId: input.workspaceId }
  if (target.format === "zip") {
    const zip = await renderCollectionZip(deps,actPrincipal,target.subject_id)
    if (!zip) return {exportId:input.exportId,assetId:null,sha256:null,skippedReason:"source_unavailable"}
    return persistRenderedAsset(deps,{input,target,bytes:zip.body,sourceDocuments:zip.sourceDocuments,principal:actPrincipal})
  }
  const rendered = await deps.directExport.renderItemExport(actPrincipal, target.subject_id, { format: target.format, view: "crop" })
  if (!rendered) return { exportId: input.exportId, assetId: null, sha256: null, skippedReason: "source_unavailable" }

  const bytes = await bodyToBytes(rendered.body)
  return persistRenderedAsset(deps, { input, target, bytes, principal: actPrincipal })
}
