import type { CanonicalPage } from "../../domain/canonical/page.schema"
import { readCanonicalManifest, readCanonicalPage } from "../../domain/canonical/read"
import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import type { VersionState } from "../../domain/publish/state-machine"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import {
  readBlobJson,
  type CorrectionRow,
  type ProjectionStore,
  type ProjectionTx,
  type ProjectionVersionTarget,
} from "../publish/store"

export interface RebuildProjectionOptions {
  readonly workspaceId?: Id<"ws">
  readonly documentVersionId?: Id<"dv">
}

export interface RebuildProjectionResult {
  readonly versionsRebuilt: number
  readonly pagesRebuilt: number
  readonly itemsRebuilt: number
  readonly correctionsApplied: number
}

export interface ProjectionService {
  rebuild(options?: RebuildProjectionOptions): Promise<RebuildProjectionResult>
}

export interface ProjectionServiceDeps {
  readonly store: ProjectionStore
  readonly blobs: BlobStore
  readonly clock: Clock
}

const ALLOWED_ITEM_FIELDS = new Set([
  "title",
  "caption",
  "summary",
  "figure_label",
  "parent_figure_title",
  "panel_label",
])

export function parseCorrectionCellKey(
  key: string,
): { readonly row: number; readonly col: number } | null {
  const rcMatch = /(?:^|\.)r(\d+)c(\d+)$/.exec(key)
  if (rcMatch) return { row: Number(rcMatch[1]), col: Number(rcMatch[2]) }
  const colonMatch = /^(\d+):(\d+)$/.exec(key)
  if (colonMatch) return { row: Number(colonMatch[1]), col: Number(colonMatch[2]) }
  return null
}

export function parseCorrectionObservationKey(
  key: string,
): { readonly seriesId: Id<"ser">; readonly xOrd: number } | null {
  const match = /^(ser_[0-9A-HJKMNP-TV-Z]{26}):(\d+)$/.exec(key)
  if (!match) return null
  return { seriesId: match[1] as Id<"ser">, xOrd: Number(match[2]) }
}

function itemStatusForVersionState(state: VersionState): "staged" | "live" | "superseded" {
  if (state === "published") return "live"
  if (state === "superseded") return "superseded"
  return "staged"
}

function extractItemFieldValue(raw: unknown): string | null {
  if (raw === null || typeof raw === "string") return raw
  if (typeof raw === "object" && "value" in raw) {
    const v = (raw as { readonly value?: unknown }).value
    if (v === null || typeof v === "string") return v
  }
  return null
}

async function applyCorrectionInTx(tx: ProjectionTx, row: CorrectionRow): Promise<boolean> {
  const parsed = JSON.parse(row.newValueJson) as unknown
  if (row.targetType === "cell") {
    const coords = parseCorrectionCellKey(row.targetKey)
    if (!coords || typeof parsed !== "object" || parsed === null) return false
    return tx.applyCellCorrection({
      itemVersionId: row.itemVersionId,
      row: coords.row,
      col: coords.col,
      patch: parsed as Readonly<Record<string, unknown>>,
    })
  }
  if (row.targetType === "observation") {
    const parsedKey = parseCorrectionObservationKey(row.targetKey)
    if (!parsedKey || typeof parsed !== "object" || parsed === null) return false
    return tx.applyObservationCorrection({
      seriesId: parsedKey.seriesId,
      xOrd: parsedKey.xOrd,
      patch: parsed as Readonly<Record<string, unknown>>,
    })
  }
  if (!ALLOWED_ITEM_FIELDS.has(row.targetKey)) return false
  return tx.applyItemFieldCorrection({
    itemVersionId: row.itemVersionId,
    field: row.targetKey,
    value: extractItemFieldValue(parsed),
  })
}

async function loadCanonicalPagesOutsideTx(
  blobs: BlobStore,
  scope: WorkspaceScope,
  manifestSha256: string,
): Promise<{ readonly page: CanonicalPage; readonly blobSha256: string; readonly artifactId: Id<"art"> | null }[]> {
  const manifest = readCanonicalManifest(await readBlobJson(blobs, scope, manifestSha256))
  const loaded: { readonly page: CanonicalPage; readonly blobSha256: string; readonly artifactId: Id<"art"> | null }[] = []
  for (const entry of manifest.pages) {
    if (!entry.pageBlobSha256) continue
    const page = readCanonicalPage(await readBlobJson(blobs, scope, entry.pageBlobSha256))
    loaded.push({ page, blobSha256: entry.pageBlobSha256, artifactId: entry.artifactId ?? null })
  }
  return loaded
}

async function rebuildSingleVersion(
  deps: ProjectionServiceDeps,
  target: ProjectionVersionTarget,
): Promise<{ readonly pages: number; readonly items: number; readonly corrections: number }> {
  const scope: WorkspaceScope = {
    workspaceId: target.workspaceId,
    actor: { kind: "system", component: "projection.rebuild" },
    requestId: `rebuild_${target.documentVersionId}`,
  }
  const loadedPages = await loadCanonicalPagesOutsideTx(deps.blobs, scope, target.manifestSha256)
  const itemStatus = itemStatusForVersionState(target.state)
  const nowIso = deps.clock.now().toISOString()

  const corrections = await deps.store.unitOfWork(target.workspaceId, async (tx) => {
    for (const entry of loadedPages) {
      await tx.upsertCanonicalPageInPlace({ ...entry, itemStatus })
    }
    await tx.linkTableContinuations(loadedPages.map((p) => p.page))
    let applied = 0
    for (const corr of await tx.listActiveCorrections(target.documentVersionId)) {
      if (await applyCorrectionInTx(tx, corr)) applied += 1
    }
    await tx.reconcileCorpusStats(nowIso)
    return applied
  })

  return {
    pages: loadedPages.length,
    items: loadedPages.reduce((sum, p) => sum + p.page.items.length, 0),
    corrections,
  }
}

export function createProjectionService(deps: ProjectionServiceDeps): ProjectionService {
  return {
    async rebuild(options: RebuildProjectionOptions = {}): Promise<RebuildProjectionResult> {
      const targets = await deps.store.listManifestVersions(options)
      let versionsRebuilt = 0
      let pagesRebuilt = 0
      let itemsRebuilt = 0
      let correctionsApplied = 0
      for (const target of targets) {
        const res = await rebuildSingleVersion(deps, target)
        versionsRebuilt += 1
        pagesRebuilt += res.pages
        itemsRebuilt += res.items
        correctionsApplied += res.corrections
      }
      return { versionsRebuilt, pagesRebuilt, itemsRebuilt, correctionsApplied }
    },
  }
}
