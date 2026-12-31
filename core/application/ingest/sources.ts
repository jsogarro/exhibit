import { rmSync } from "node:fs"

import type { Clock } from "../../domain/clock"
import type { DiskSpace } from "../../domain/disk"
import type { Id } from "../../domain/ids"
import { resolveWorkspaceCaps, type UploadCaps } from "../../domain/ingest/caps"
import { computePreflightReservationBytes } from "../../domain/ingest/disk"
import { type DensityProfile, estimateIngestCost, type PriceProvider } from "../../domain/ingest/estimate"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { WorkspaceScope } from "../ports/catalog"
import { PdfPreflightError, type PdfProcessor } from "../ports/pdf"
import type { SourceFolderScanner } from "../ports/source-folder"
import {
  type ExistingSourceDoc,
  type FolderSourceRecord,
  inboxFilePath,
  IngestError,
  type IngestStore,
  type PurgedSourceTombstone,
} from "./inbox"

export interface ScannedWithHash {
  readonly locator: string; readonly absPath: string; readonly sizeBytes: number; readonly sha256: string
}

export interface DetectedMove {
  readonly documentId: Id<"doc">; readonly fromLocator: string; readonly toLocator: string; readonly sha256: string
}

export interface FolderSyncPlan {
  readonly moves: readonly DetectedMove[]
  readonly toIngest: readonly ScannedWithHash[]
  readonly unchangedCount: number
  readonly purgedSourcePresent: readonly string[]
}

function collectSingleShaMoves(
  disappearedBySha: Map<string, ExistingSourceDoc[]>,
  newBySha: Map<string, ScannedWithHash[]>,
): { readonly moves: DetectedMove[]; readonly movedLocators: Set<string> } {
  const moves: DetectedMove[] = []
  const movedLocators = new Set<string>()
  for (const [sha256, newFiles] of newBySha.entries()) {
    const goneDocs = disappearedBySha.get(sha256)
    if (goneDocs?.length === 1 && newFiles.length === 1) {
      moves.push({ documentId: goneDocs[0].documentId, fromLocator: goneDocs[0].locator, toLocator: newFiles[0].locator, sha256 })
      movedLocators.add(newFiles[0].locator)
    }
  }
  return { moves, movedLocators }
}

function classifyRemainingFiles(
  scannedFiles: readonly ScannedWithHash[],
  existingByLocator: ReadonlyMap<string, ExistingSourceDoc>,
  movedLocators: ReadonlySet<string>,
  purgedSet: ReadonlySet<string>,
): {
  readonly toIngest: ScannedWithHash[]
  readonly unchangedCount: number
  readonly purgedSourcePresent: string[]
} {
  const toIngest: ScannedWithHash[] = []
  const purgedSourcePresent: string[] = []
  let unchangedCount = 0
  for (const file of scannedFiles) {
    if (movedLocators.has(file.locator)) continue
    const existing = existingByLocator.get(file.locator)
    // A document in the trash is treated as unchanged and never re-ingested (AC-27@M5)
    if (existing && (existing.trashed || existing.sha256 === file.sha256)) {
      unchangedCount += 1
      continue
    }
    // After purge, a file at its locator with its exact sha256 is skipped as purged_source_present (AC-27@M5)
    if (purgedSet.has(`${file.locator}\0${file.sha256}`)) {
      purgedSourcePresent.push(file.locator)
      continue
    }
    toIngest.push(file)
  }
  return { toIngest, unchangedCount, purgedSourcePresent }
}

/**
 * R45 move detection keyed on sha256 (1 disappeared + 1 new => move; ties record no move).
 */
export function planFolderSync(
  existingDocs: readonly ExistingSourceDoc[],
  scannedFiles: readonly ScannedWithHash[],
  purgedTombstones: readonly PurgedSourceTombstone[] = [],
): FolderSyncPlan {
  const existingByLocator = new Map(existingDocs.map((d) => [d.locator, d]))
  const scannedByLocator = new Map(scannedFiles.map((f) => [f.locator, f]))
  const purgedSet = new Set(purgedTombstones.map((t) => `${t.locator}\0${t.sha256}`))

  const disappearedBySha = new Map<string, ExistingSourceDoc[]>()
  for (const doc of existingDocs) {
    if (!doc.trashed && !scannedByLocator.has(doc.locator) && doc.sha256) {
      const list = disappearedBySha.get(doc.sha256) ?? []
      list.push(doc)
      disappearedBySha.set(doc.sha256, list)
    }
  }

  const newBySha = new Map<string, ScannedWithHash[]>()
  for (const file of scannedFiles) {
    if (!existingByLocator.has(file.locator)) {
      const list = newBySha.get(file.sha256) ?? []
      list.push(file)
      newBySha.set(file.sha256, list)
    }
  }

  const { moves, movedLocators } = collectSingleShaMoves(disappearedBySha, newBySha)
  const { toIngest, unchangedCount, purgedSourcePresent } = classifyRemainingFiles(
    scannedFiles,
    existingByLocator,
    movedLocators,
    purgedSet,
  )
  return { moves, toIngest, unchangedCount, purgedSourcePresent }
}

export interface SourceSyncDeps {
  readonly dataRoot: string; readonly defaultCaps: UploadCaps; readonly densities: DensityProfile
  readonly getPrices: PriceProvider; readonly store: IngestStore; readonly disk: DiskSpace
  readonly pdf: PdfProcessor; readonly scanner: SourceFolderScanner; readonly clock: Clock
}

export interface SourceSyncResult {
  readonly sourceId: Id<"src">
  readonly moved: number
  readonly enqueued: number
  readonly duplicates: number
  readonly unchanged: number
  readonly rejected: number
  readonly purgedSourcePresent: readonly string[]
}

function parseFolderRootPath(configJson: string): string {
  const parsed = JSON.parse(configJson) as { readonly rootPath?: unknown }
  if (typeof parsed.rootPath !== "string" || parsed.rootPath.trim().length === 0) {
    throw new Error("Source config missing rootPath")
  }
  return parsed.rootPath
}

export async function createFolderSource(
  deps: Pick<SourceSyncDeps, "store" | "clock">,
  req: { readonly principal: Principal; readonly name: string; readonly rootPath: string; readonly pollMinutes?: number; readonly requestId: string },
): Promise<FolderSourceRecord> {
  const scope = toWorkspaceScope(req.principal, req.requestId)
  if (req.principal.kind !== "user") {
    throw new IngestError({ status: 403, code: "forbidden", title: "Source creation requires a user principal" })
  }
  return deps.store.createSourceInTx(scope, {
    kind: "local_folder",
    name: req.name,
    configJson: JSON.stringify({ rootPath: req.rootPath, pollMinutes: req.pollMinutes ?? 15 }),
    userId: req.principal.userId,
    nowIso: deps.clock.now().toISOString(),
  })
}

export async function triggerSourceSync(
  deps: Pick<SourceSyncDeps, "store" | "clock">,
  req: { readonly principal: Principal; readonly sourceId: Id<"src">; readonly requestId: string },
): Promise<{ readonly sourceId: Id<"src">; readonly jobId: Id<"job"> }> {
  const scope = toWorkspaceScope(req.principal, req.requestId)
  const existing = await deps.store.getSource(scope.workspaceId, req.sourceId)
  if (!existing) throw new IngestError({ status: 404, code: "not_found", title: "Source not found" })
  const jobId = await deps.store.enqueueSourceSyncInTx(scope, req.sourceId, deps.clock.now().toISOString())
  return { sourceId: req.sourceId, jobId }
}

async function ingestFolderFile(
  deps: SourceSyncDeps,
  params: { readonly scope: WorkspaceScope; readonly sourceId: Id<"src">; readonly file: ScannedWithHash; readonly caps: UploadCaps; readonly nowIso: string },
): Promise<"enqueued" | "duplicate" | "rejected"> {
  const { scope, sourceId, file, caps, nowIso } = params
  const expiresAt = new Date(deps.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString()
  const created = await deps.store.createUploadSessionInTx(scope, {
    sourceId, maxFilesPerBatch: caps.maxFilesPerBatch,
    filename: file.locator.split("/").pop() ?? file.locator, locator: file.locator,
    declaredBytes: file.sizeBytes, declaredSha256: file.sha256, expiresAt, nowIso,
    userId: scope.actor.kind === "user" ? scope.actor.userId : ("" as Id<"usr">),
  })
  const destPath = inboxFilePath(deps.dataRoot, created.id)
  try {
    const copied = await deps.scanner.copyToInbox(file.absPath, destPath, caps.maxUploadBytes)
    await deps.store.recordUploadedContentInTx(scope, { id: created.id, sizeBytes: copied.sizeBytes, sha256: copied.sha256, nowIso })
    const info = await deps.pdf.preflight(destPath, { maxPages: caps.maxPages, maxPagePoints: caps.maxPagePoints })
    const estimate = estimateIngestCost(info.pageCount, deps.densities, deps.getPrices)
    const needBytes = computePreflightReservationBytes(copied.sizeBytes, info.pageCount, caps.renderBytesPerPage)
    const freeBytes = await deps.disk.freeBytes(deps.dataRoot)
    const outcome = await deps.store.completeUploadInTx(scope, {
      inboxItemId: created.id, sourceId, locator: file.locator, sha256: copied.sha256,
      sizeBytes: copied.sizeBytes, pageCount: info.pageCount, sandboxLevel: info.sandboxLevel,
      estimate, needBytes, freeBytes, minFreeBytes: caps.minFreeDiskBytes, autoStart: true, nowIso,
    })
    if (outcome.kind === "queued") return "enqueued"
    rmSync(destPath, { force: true })
    return outcome.kind === "duplicate" ? "duplicate" : "rejected"
  } catch (err) {
    rmSync(destPath, { force: true })
    const code = err instanceof PdfPreflightError ? err.code : "unreadable"
    await deps.store.rejectInboxItemInTx(scope, { id: created.id, rejectionCode: code, reason: err instanceof Error ? err.message : "Source file rejected", nowIso })
    return "rejected"
  }
}

export async function runSourceSyncJob(
  deps: SourceSyncDeps,
  scope: WorkspaceScope,
  payload: { readonly sourceId: Id<"src">; readonly stabilityDelayMs?: number },
): Promise<SourceSyncResult> {
  const source = await deps.store.getSource(scope.workspaceId, payload.sourceId)
  if (!source) {
    throw Object.assign(new Error(`Source ${payload.sourceId} not found`), { code: "source_not_found", retryable: false })
  }
  const rootPath = parseFolderRootPath(source.configJson)
  const caps = resolveWorkspaceCaps(deps.defaultCaps, await deps.store.getWorkspaceSettingsJson(scope.workspaceId))
  const nowIso = deps.clock.now().toISOString()

  const scanned = await deps.scanner.scan(rootPath, { stabilityDelayMs: payload.stabilityDelayMs ?? 0 })
  const hashed: ScannedWithHash[] = []
  for (const f of scanned) {
    const { sha256, sizeBytes } = await deps.scanner.hashFile(f.absPath)
    hashed.push({ locator: f.locator, absPath: f.absPath, sizeBytes, sha256 })
  }
  const existingDocs = await deps.store.listSourceDocuments(scope.workspaceId, source.id)
  const purgedTombstones = deps.store.listPurgedSourceTombstones
    ? await deps.store.listPurgedSourceTombstones(scope.workspaceId)
    : []
  const plan = planFolderSync(existingDocs, hashed, purgedTombstones)

  for (const move of plan.moves) {
    await deps.store.moveDocumentLocatorInTx(scope, { documentId: move.documentId, sourceId: source.id, newLocator: move.toLocator, nowIso })
  }

  let enqueued = 0
  let duplicates = 0
  let rejected = 0
  for (const file of plan.toIngest) {
    const res = await ingestFolderFile(deps, { scope, sourceId: source.id, file, caps, nowIso })
    if (res === "enqueued") enqueued += 1
    else if (res === "duplicate") duplicates += 1
    else rejected += 1
  }

  await deps.store.markSourceSynced({ workspaceId: scope.workspaceId, sourceId: source.id, nowIso, error: null })
  return {
    sourceId: source.id,
    moved: plan.moves.length,
    enqueued,
    duplicates,
    unchanged: plan.unchangedCount,
    rejected,
    purgedSourcePresent: plan.purgedSourcePresent,
  }
}
