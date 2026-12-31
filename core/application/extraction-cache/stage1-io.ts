import { createWriteStream, mkdirSync } from "node:fs"
import * as path from "node:path"

import type { Id } from "../../domain/ids"
import { runRenderStep } from "../ingest/render-step"
import type { BlobStore } from "../ports/blob"
import type { WorkspaceScope } from "../ports/catalog"
import type { RenderedPageFile } from "../ports/pdf"
import type { ExtractVersionInput, ExtractVersionOutcome, Stage1Deps, VersionExtractContextRow } from "./stage1-types"
import { buildAndFinalizeManifest } from "./stage1-commit"
import type { resolveStage1RouteInfo } from "./stage1-model"

export function isBlankGray(pageText: string, pixels: Uint8Array | null): boolean {
  if (pageText.trim().length > 0 || !pixels || pixels.length === 0) return false
  let sum = 0
  for (const px of pixels) sum += px
  const mean = sum / pixels.length
  let sq = 0
  for (const px of pixels) {
    const d = px - mean
    sq += d * d
  }
  return Math.sqrt(sq / pixels.length) <= 2
}

export async function writeBlobToFile(params: {
  readonly blobs: BlobStore
  readonly scope: WorkspaceScope
  readonly sha256: string
  readonly destPath: string
}): Promise<void> {
  mkdirSync(path.dirname(params.destPath), { recursive: true })
  const stream = await params.blobs.get(
    params.scope,
    { workspaceId: params.scope.workspaceId, sha256: params.sha256, sizeBytes: 0, mime: "application/pdf" },
    { verify: true },
  )
  const reader = stream.getReader()
  const out = createWriteStream(params.destPath)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!out.write(value)) {
        await new Promise<void>((resolve) => {
          out.once("drain", resolve)
        })
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => {
        if (err) reject(err)
        else resolve()
      })
    })
  } catch (err) {
    out.destroy()
    throw err
  }
}

export async function renderTargetPages(params: {
  readonly deps: Stage1Deps
  readonly input: ExtractVersionInput
  readonly ctxRow: VersionExtractContextRow
  readonly pdfPath: string
  readonly jobTmpDir: string
  readonly totalPages: number
  readonly targetPages: readonly number[] | undefined
  readonly pagesToRun: readonly number[]
}): Promise<Map<number, RenderedPageFile>> {
  const { deps, input, ctxRow, pdfPath, jobTmpDir, totalPages, targetPages, pagesToRun } = params
  const renderedByPage = new Map<number, RenderedPageFile>()
  if (targetPages !== undefined) {
    const outDir = path.join(jobTmpDir, "pages")
    for (const p of pagesToRun) {
      const files = await deps.pdf.renderPages(pdfPath, outDir, { firstPage: p, lastPage: p })
      for (const f of files) renderedByPage.set(f.page, f)
    }
    return renderedByPage
  }
  if (pagesToRun.length === 0) return renderedByPage
  const renderRes = await runRenderStep(
    { dataRoot: deps.dataRoot, pdf: deps.pdf, ingestStore: deps.ingestStore, clock: deps.clock },
    {
      workspaceId: input.workspaceId, jobId: input.jobId,
      inboxItemId: (input.inboxItemId ?? ctxRow.inboxItemId ?? input.jobId) as Id<"up">,
      pdfPath, pageCount: totalPages, chunkSize: 25,
    },
  )
  for (const f of renderRes.pages) renderedByPage.set(f.page, f)
  return renderedByPage
}

export async function finishVersionExtraction(params: {
  readonly deps: Stage1Deps
  readonly input: ExtractVersionInput
  readonly scope: WorkspaceScope
  readonly ctxRow: VersionExtractContextRow
  readonly totalPages: number
  readonly routeInfo: ReturnType<typeof resolveStage1RouteInfo>
  readonly isLiveRetry: boolean
  readonly loopRes: {
    readonly pagesProcessed: number
    readonly pagesCommitted?: number
    readonly pagesReused: number
    readonly gatewayCalls: number
    readonly stopped: "none" | "canceled" | "budget"
  }
}): Promise<ExtractVersionOutcome> {
  const { deps, input, scope, ctxRow, routeInfo, isLiveRetry, loopRes } = params
  const stats = { pagesProcessed: loopRes.pagesProcessed, pagesReused: loopRes.pagesReused, gatewayCalls: loopRes.gatewayCalls }
  const pagesCommitted = loopRes.pagesCommitted ?? 0
  const finalizeManifest = () =>
    buildAndFinalizeManifest({
      deps, scope, leaseOwner: input.leaseOwner, ctxRow, totalPages: params.totalPages,
      extractorFingerprint: routeInfo.extractorFingerprint, routePolicyVersion: routeInfo.decision.tableVersion,
      rendererVersion: routeInfo.rendererVersion, isLiveRetry,
    })
  if (loopRes.stopped === "canceled") {
    if (isLiveRetry && pagesCommitted > 0) {
      await finalizeManifest()
    } else if (!isLiveRetry) {
      await deps.store.markVersionFailed?.({
        workspaceId: input.workspaceId,
        documentVersionId: ctxRow.documentVersionId,
        inboxItemId: input.inboxItemId ?? ctxRow.inboxItemId,
        nowIso: deps.clock.now().toISOString(),
      })
    }
    return { status: "canceled", ...stats }
  }
  if (loopRes.stopped === "budget") {
    if (isLiveRetry && pagesCommitted > 0) {
      await finalizeManifest()
    } else if (!isLiveRetry) {
      await deps.store.markVersionNeedsReview({
        workspaceId: input.workspaceId, documentVersionId: ctxRow.documentVersionId,
        inboxItemId: input.inboxItemId ?? ctxRow.inboxItemId, reason: "budget_exceeded",
        message: "Extraction stopped because job budget was exceeded; re-approve with a higher budget to resume",
        nowIso: deps.clock.now().toISOString(),
      })
    }
    return { status: "needs_review", ...stats }
  }
  const fin = await finalizeManifest()
  if (isLiveRetry) return { status: "staged", ...stats }
  if (fin.state === "failed") {
    if (ctxRow.inboxItemId) {
      await deps.ingestStore.transitionInboxState({ workspaceId: input.workspaceId, inboxItemId: ctxRow.inboxItemId, nextState: "failed", nowIso: deps.clock.now().toISOString() })
    }
    return { status: "failed", ...stats }
  }
  const publishJobId = await deps.store.enqueuePublishVersion({
    workspaceId: input.workspaceId, documentId: ctxRow.documentId, documentVersionId: ctxRow.documentVersionId,
    inboxItemId: input.inboxItemId ?? ctxRow.inboxItemId, nowIso: deps.clock.now().toISOString(),
  })
  return { status: "staged", ...stats, publishJobId }
}
