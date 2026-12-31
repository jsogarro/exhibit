import { createHash } from "node:crypto"
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { DiskSpace } from "../../domain/disk"
import type { Id } from "../../domain/ids"
import { hasPdfMagic, type RejectCode, resolveWorkspaceCaps, type UploadCaps } from "../../domain/ingest/caps"
import { computePreflightReservationBytes, computeUploadDiskNeed } from "../../domain/ingest/disk"
import { type DensityProfile, estimateIngestCost, type IngestEstimate, type PriceProvider } from "../../domain/ingest/estimate"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"
import { PdfPreflightError, type PdfPreflightInfo, type PdfProcessor } from "../ports/pdf"
import { inboxFilePath, inboxPartPath, IngestError, type IngestStore, sweepInboxOrphans } from "./inbox"

export interface UploadServiceDeps {
  readonly dataRoot: string; readonly defaultCaps: UploadCaps; readonly densities: DensityProfile
  readonly getPrices: PriceProvider; readonly store: IngestStore; readonly disk: DiskSpace
  readonly pdf: PdfProcessor; readonly clock: Clock
}

export interface CreateUploadInput {
  readonly filename: string; readonly bytes: number; readonly sha256: string
  readonly contentType?: string; readonly batchId?: Id<"upb">; readonly sourceId?: Id<"src">; readonly locator?: string
}

export interface CreateUploadResponse {
  readonly id: Id<"up">; readonly batchId: Id<"upb">; readonly uploadUrl: string
  readonly method: "PUT"; readonly expiresAt: string
}

export interface UploadContentResponse {
  readonly id: Id<"up">; readonly sha256: string; readonly sizeBytes: number; readonly state: "hashing"
}

export interface CompleteUploadResponse {
  readonly inboxItemId: Id<"up">; readonly jobId: Id<"job">; readonly duplicate: false; readonly estimate: IngestEstimate
}

export interface UploadGcResult { readonly expiredCount: number; readonly removedOrphans: readonly string[] }

const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000

function rejectCodeToHttpStatus(code: RejectCode): { readonly status: number; readonly problemCode: string } {
  if (code === "not_pdf") return { status: 415, problemCode: "not_pdf" }
  if (code === "too_large") return { status: 413, problemCode: "payload_too_large" }
  if (code === "encrypted") return { status: 422, problemCode: "pdf_encrypted" }
  if (code === "disk_full") return { status: 507, problemCode: "disk_full" }
  return { status: 422, problemCode: code }
}

async function resolveCaps(deps: UploadServiceDeps, workspaceId: Id<"ws">): Promise<UploadCaps> {
  return resolveWorkspaceCaps(deps.defaultCaps, await deps.store.getWorkspaceSettingsJson(workspaceId))
}

function resolveUserId(principal: Principal): Id<"usr"> {
  if (principal.kind === "user" || principal.kind === "apiKey") return principal.userId
  throw new IngestError({ status: 403, code: "forbidden", title: "Uploads require a user principal" })
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertSafeFilename(filename: string): void {
  const trimmed = filename.trim()
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    hasControlChars(filename)
  ) {
    throw new IngestError({ status: 400, code: "invalid_parameter", title: "Invalid upload filename" })
  }
}

function assertSafeLocator(locator: string): void {
  const trimmed = locator.trim()
  if (
    trimmed.length === 0 ||
    locator.startsWith("/") ||
    locator.includes("\\") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    hasControlChars(locator)
  ) {
    throw new IngestError({ status: 400, code: "invalid_parameter", title: "Invalid upload locator" })
  }
  const segments = locator.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new IngestError({ status: 400, code: "invalid_parameter", title: "Invalid upload locator" })
  }
}

export async function createUploadSession(
  deps: UploadServiceDeps,
  req: { readonly principal: Principal; readonly input: CreateUploadInput; readonly requestId: string },
): Promise<CreateUploadResponse> {
  const scope = toWorkspaceScope(req.principal, req.requestId)
  const userId = resolveUserId(req.principal)
  assertSafeFilename(req.input.filename)
  if (req.input.locator !== undefined) assertSafeLocator(req.input.locator)
  const caps = await resolveCaps(deps, scope.workspaceId)
  if (req.input.bytes > caps.maxUploadBytes) {
    throw new IngestError({ status: 413, code: "payload_too_large", title: "Upload exceeds size limit", rejectionCode: "too_large" })
  }
  const freeBytes = await deps.disk.freeBytes(deps.dataRoot)
  if (freeBytes < computeUploadDiskNeed(req.input.bytes, caps.minFreeDiskBytes)) {
    throw new IngestError({ status: 507, code: "disk_full", title: "Insufficient disk space", rejectionCode: "disk_full" })
  }
  const nowMs = deps.clock.now().getTime()
  const nowIso = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + UPLOAD_TTL_MS).toISOString()
  const sourceId = req.input.sourceId ?? (await deps.store.ensureUploadSource(scope, nowIso))
  const created = await deps.store.createUploadSessionInTx(scope, {
    sourceId, batchId: req.input.batchId, maxFilesPerBatch: caps.maxFilesPerBatch,
    filename: req.input.filename, locator: req.input.locator ?? req.input.filename,
    declaredBytes: req.input.bytes, declaredSha256: req.input.sha256.toLowerCase(), expiresAt, nowIso, userId,
  })
  return { id: created.id, batchId: created.batchId, uploadUrl: `/v1/uploads/${created.id}/content`, method: "PUT", expiresAt: created.expiresAt }
}

function appendPrefix(prefix: Uint8Array, chunk: Uint8Array): Uint8Array {
  const merged = new Uint8Array(prefix.byteLength + chunk.byteLength)
  merged.set(prefix, 0)
  merged.set(chunk, prefix.byteLength)
  return merged
}

async function checkMagicHeader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  prefix: Uint8Array,
  chunk: Uint8Array,
): Promise<{ readonly checked: boolean; readonly prefix: Uint8Array }> {
  const nextPrefix = appendPrefix(prefix, chunk)
  if (nextPrefix.byteLength < 5) return { checked: false, prefix: nextPrefix }
  if (!hasPdfMagic(nextPrefix)) {
    await reader.cancel()
    throw new IngestError({ status: 415, code: "not_pdf", title: "Unsupported media type", rejectionCode: "not_pdf" })
  }
  return { checked: true, prefix: nextPrefix }
}

function openPartWithPrefix(partPath: string, prefix: Uint8Array, hasher: ReturnType<typeof createHash>): number {
  mkdirSync(path.dirname(partPath), { recursive: true })
  const fd = openSync(partPath, "w")
  writeSync(fd, prefix)
  hasher.update(prefix)
  return fd
}

async function pumpPartStream(params: {
  readonly partPath: string; readonly stream: ReadableStream<Uint8Array>; readonly maxBytes: number
  readonly hasher: ReturnType<typeof createHash>
}): Promise<{ readonly fd: number; readonly sizeBytes: number }> {
  const reader = params.stream.getReader()
  let sizeBytes = 0
  let fd: number | null = null
  let magic: { readonly checked: boolean; readonly prefix: Uint8Array } = { checked: false, prefix: new Uint8Array(0) }
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const chunk = next.value
      if (chunk.byteLength === 0) continue
      sizeBytes += chunk.byteLength
      if (sizeBytes > params.maxBytes) {
        await reader.cancel()
        throw new IngestError({ status: 413, code: "payload_too_large", title: "Upload exceeds size limit", rejectionCode: "too_large" })
      }
      if (fd !== null) {
        writeSync(fd, chunk)
        params.hasher.update(chunk)
        continue
      }
      magic = await checkMagicHeader(reader, magic.prefix, chunk)
      if (magic.checked) fd = openPartWithPrefix(params.partPath, magic.prefix, params.hasher)
    }
    if (!magic.checked || fd === null) {
      throw new IngestError({ status: 415, code: "not_pdf", title: "Unsupported media type", rejectionCode: "not_pdf" })
    }
    return { fd, sizeBytes }
  } catch (err) {
    if (fd !== null) {
      closeSync(fd)
      rmSync(params.partPath, { force: true })
    }
    throw err
  }
}

async function streamUploadToPart(params: {
  readonly partPath: string; readonly stream: ReadableStream<Uint8Array>; readonly maxBytes: number
}): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const hasher = createHash("sha256")
  const { fd, sizeBytes } = await pumpPartStream({ partPath: params.partPath, stream: params.stream, maxBytes: params.maxBytes, hasher })
  let closed = false
  try {
    fsyncSync(fd)
    return { sha256: hasher.digest("hex"), sizeBytes }
  } catch (err) {
    closeSync(fd)
    closed = true
    rmSync(params.partPath, { force: true })
    throw err
  } finally {
    if (!closed) closeSync(fd)
  }
}

export async function uploadSessionContent(
  deps: UploadServiceDeps,
  req: { readonly principal: Principal; readonly inboxItemId: Id<"up">; readonly stream: ReadableStream<Uint8Array> | null; readonly requestId: string },
): Promise<UploadContentResponse> {
  const scope = toWorkspaceScope(req.principal, req.requestId)
  const item = await deps.store.getInboxItem(scope.workspaceId, req.inboxItemId)
  if (!item) throw new IngestError({ status: 404, code: "not_found", title: "Upload session not found" })
  if (item.state !== "receiving") throw new IngestError({ status: 409, code: "conflict", title: "Upload session is not receiving content" })
  if (!req.stream) throw new IngestError({ status: 415, code: "not_pdf", title: "Missing PDF body", rejectionCode: "not_pdf" })

  const caps = await resolveCaps(deps, scope.workspaceId)
  const partPath = inboxPartPath(deps.dataRoot, req.inboxItemId)
  const finalPath = inboxFilePath(deps.dataRoot, req.inboxItemId)
  const nowIso = deps.clock.now().toISOString()

  let streamed: { readonly sha256: string; readonly sizeBytes: number }
  try {
    streamed = await streamUploadToPart({ partPath, stream: req.stream, maxBytes: caps.maxUploadBytes })
  } catch (err) {
    if (err instanceof IngestError && err.rejectionCode) {
      await deps.store.rejectInboxItemInTx(scope, { id: req.inboxItemId, rejectionCode: err.rejectionCode, reason: err.message, nowIso })
    }
    throw err
  }
  renameSync(partPath, finalPath)
  await deps.store.recordUploadedContentInTx(scope, { id: req.inboxItemId, sizeBytes: streamed.sizeBytes, sha256: streamed.sha256, nowIso })
  return { id: req.inboxItemId, sha256: streamed.sha256, sizeBytes: streamed.sizeBytes, state: "hashing" }
}

async function runPreflightOrReject(
  deps: UploadServiceDeps,
  params: { readonly scope: WorkspaceScope; readonly inboxItemId: Id<"up">; readonly filePath: string; readonly caps: UploadCaps; readonly nowIso: string },
): Promise<PdfPreflightInfo> {
  try {
    return await deps.pdf.preflight(params.filePath, { maxPages: params.caps.maxPages, maxPagePoints: params.caps.maxPagePoints })
  } catch (err) {
    rmSync(params.filePath, { force: true })
    const rejectCode: RejectCode = err instanceof PdfPreflightError ? err.code : "unreadable"
    const detail = err instanceof Error ? err.message : "PDF preflight rejected"
    await deps.store.rejectInboxItemInTx(params.scope, { id: params.inboxItemId, rejectionCode: rejectCode, reason: detail, nowIso: params.nowIso })
    const mapped = rejectCodeToHttpStatus(rejectCode)
    throw new IngestError({ status: mapped.status, code: mapped.problemCode, title: "PDF preflight rejected", detail, rejectionCode: rejectCode })
  }
}

export async function completeUploadSession(
  deps: UploadServiceDeps,
  req: { readonly principal: Principal; readonly inboxItemId: Id<"up">; readonly autoStart?: boolean; readonly requestId: string; readonly afterEnqueueInTx?: () => void },
): Promise<CompleteUploadResponse> {
  const scope = toWorkspaceScope(req.principal, req.requestId)
  const item = await deps.store.getInboxItem(scope.workspaceId, req.inboxItemId)
  if (!item) throw new IngestError({ status: 404, code: "not_found", title: "Upload session not found" })
  const filePath = inboxFilePath(deps.dataRoot, req.inboxItemId)
  if (item.state !== "hashing" || !item.sha256 || item.sizeBytes === null || !existsSync(filePath)) {
    throw new IngestError({ status: 409, code: "conflict", title: "Upload content not ready for completion" })
  }
  const nowIso = deps.clock.now().toISOString()
  if (item.declaredSha256 && item.sha256 !== item.declaredSha256) {
    rmSync(filePath, { force: true })
    await deps.store.rejectInboxItemInTx(scope, { id: req.inboxItemId, rejectionCode: "unreadable", reason: "Uploaded checksum does not match declared sha256", nowIso })
    throw new IngestError({ status: 422, code: "checksum_mismatch", title: "Checksum mismatch", detail: "Uploaded content sha256 does not match declared sha256" })
  }
  const caps = await resolveCaps(deps, scope.workspaceId)
  const info = await runPreflightOrReject(deps, { scope, inboxItemId: req.inboxItemId, filePath, caps, nowIso })
  const estimate = estimateIngestCost(info.pageCount, deps.densities, deps.getPrices)
  const needBytes = computePreflightReservationBytes(item.sizeBytes, info.pageCount, caps.renderBytesPerPage)
  const freeBytes = await deps.disk.freeBytes(deps.dataRoot)

  const outcome = await deps.store.completeUploadInTx(scope, {
    inboxItemId: req.inboxItemId, sourceId: item.sourceId, locator: item.locator,
    sha256: item.sha256, sizeBytes: item.sizeBytes, pageCount: info.pageCount, sandboxLevel: info.sandboxLevel,
    estimate, needBytes, freeBytes, minFreeBytes: caps.minFreeDiskBytes,
    autoStart: req.autoStart ?? true, nowIso, afterEnqueueInTx: req.afterEnqueueInTx,
  })
  if (outcome.kind === "disk_full") {
    rmSync(filePath, { force: true })
    throw new IngestError({ status: 507, code: "disk_full", title: "Insufficient disk space", rejectionCode: "disk_full" })
  }
  if (outcome.kind === "duplicate") {
    rmSync(filePath, { force: true })
    throw new IngestError({ status: 409, code: "duplicate", title: "Duplicate document content", duplicateOfDocumentId: outcome.duplicateOfDocumentId })
  }
  if (!outcome.jobId) throw new Error("Expected preflight jobId on queued completion")
  return {
    inboxItemId: req.inboxItemId,
    jobId: outcome.jobId,
    duplicate: false,
    estimate,
  }
}

export async function runUploadGc(deps: {
  readonly dataRoot: string
  readonly store: Pick<IngestStore, "expireStaleUploadSessions" | "listLiveInboxIds">
  readonly clock: Clock
}): Promise<UploadGcResult> {
  const expiredIds = await deps.store.expireStaleUploadSessions(deps.clock.now().toISOString())
  for (const id of expiredIds) {
    rmSync(inboxFilePath(deps.dataRoot, id), { force: true })
    rmSync(inboxPartPath(deps.dataRoot, id), { force: true })
  }
  const removedOrphans = await sweepInboxOrphans(deps.dataRoot, () => deps.store.listLiveInboxIds())
  return { expiredCount: expiredIds.length, removedOrphans }
}
