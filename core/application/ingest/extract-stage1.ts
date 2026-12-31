import { mkdirSync, readFileSync, rmSync } from "node:fs"
import * as path from "node:path"

import type { CanonicalWarning } from "../../domain/canonical/page.schema"
import { filterChartsWithoutGraphics } from "../../domain/extraction/stage1/graphics"
import { buildSearchDocument, cropArgs, toBox } from "../../domain/extraction/stage1/parse"
import { RENDER_DPI, type DetectedItem, type PageSize } from "../../domain/extraction/stage1/prompt"
import { refineStage1Tables } from "../../domain/extraction/stage1/tables"
import type { PreviousItemRef } from "../../domain/matching/items"
import { buildAndFinalizeManifest, commitPageBatchUnderLease } from "../extraction-cache/stage1-commit"
import { finishVersionExtraction, isBlankGray, renderTargetPages, writeBlobToFile } from "../extraction-cache/stage1-io"
import { callStage1Model, resolveStage1RouteInfo } from "../extraction-cache/stage1-model"
import type {
  ExtractPagesInput,
  ExtractVersionInput,
  ExtractVersionOutcome,
  PreparedItemArtifact,
  PreparedPageWork,
  Stage1Deps,
  VersionExtractContextRow,
} from "../extraction-cache/stage1-types"
import type { WorkspaceScope } from "../ports/catalog"
import { GatewayError } from "../ports/gateway"
import type { RenderedPageFile } from "../ports/pdf"
import { Stage1BudgetExceededError } from "./budget"
import { cropItemSandboxed } from "./crops"
import { assignItemIdsFromPrevious, tryReuseCachedPage } from "./reuse"

export type {
  ExtractPagesInput,
  ExtractVersionInput,
  ExtractVersionOutcome,
  StagedPageRecord,
  Stage1Deps,
  Stage1Store,
  VersionExtractContextRow,
} from "../extraction-cache/stage1-types"

export const DEFAULT_BLOB_COMMIT_BATCH_SIZE = 10

interface PagePrepContext {
  readonly deps: Stage1Deps
  readonly input: ExtractVersionInput
  readonly scope: WorkspaceScope
  readonly pdfPath: string
  readonly cropsDir: string
  readonly rendered: RenderedPageFile
  readonly pageText: string
  readonly pageSize: PageSize | undefined
  readonly extractorFingerprint: string
  readonly routePolicyVersion: string
  readonly promptSha: string
  readonly schemaSha: string
  readonly rendererVersion: string
  readonly estimateMicros: number
  readonly force: boolean
  readonly unclaimedPrevious: PreviousItemRef[]
}

async function buildFreshItems(params: {
  readonly ctx: PagePrepContext
  readonly items: readonly DetectedItem[]
}): Promise<PreparedItemArtifact[]> {
  const { ctx, items } = params
  const assignedItemIds = assignItemIdsFromPrevious({
    items: items.map((item, ordinal) => ({
      kind: item.kind, title: item.title, parentFigureTitle: item.parent_figure_title ?? null,
      panelLabel: item.panel_label ?? null, summary: item.summary,
      canonicalHashInput: buildSearchDocument(item), pageNo: ctx.rendered.page, ordinal,
    })),
    unclaimedPrevious: ctx.unclaimedPrevious, hasher: ctx.deps.hasher, idGen: ctx.deps.idGen,
  })
  const out: PreparedItemArtifact[] = []
  for (let ordinal = 0; ordinal < items.length; ordinal += 1) {
    const det = items[ordinal]
    const args = cropArgs(toBox(det.box_2d), ctx.pageSize, ctx.rendered.page)
    const outPath = path.join(ctx.cropsDir, `p${String(ctx.rendered.page)}-${String(ordinal)}.jpg`)
    const cropped = await cropItemSandboxed({
      sandbox: ctx.deps.sandbox, pdfPath: ctx.pdfPath, args, outPath, pagePath: ctx.rendered.jpegPath, dpi: RENDER_DPI,
    })
    out.push({
      detected: det, itemId: assignedItemIds[ordinal], itemVersionId: ctx.deps.idGen.next("itv"),
      ordinal, cropPath: cropped.isPageFallback ? null : cropped.path, cropIsPageFallback: cropped.isPageFallback,
    })
  }
  return out
}

async function attemptReuseWork(
  params: PagePrepContext,
  baseWork: Omit<PreparedPageWork, "status" | "failureReason" | "itemsDropped" | "warnings" | "reusedPage" | "freshItems">,
): Promise<PreparedPageWork | null> {
  const { deps, input, scope, rendered, pageText } = params
  const reused = await tryReuseCachedPage({
    cacheStore: deps.store.cache, blobs: deps.blobs, scope,
    documentId: input.documentId, documentVersionId: input.documentVersionId,
    pageNo: rendered.page, widthPt: baseWork.widthPt, heightPt: baseWork.heightPt,
    hasText: pageText.trim().length > 0,
    textSha256: pageText.length > 0 ? deps.hasher.sha256(pageText) : null,
    imageSha256: baseWork.renderSha256, renderSha256: baseWork.renderSha256,
    extractorFingerprint: params.extractorFingerprint, routePolicyVersion: params.routePolicyVersion,
    force: params.force, unclaimedPrevious: params.unclaimedPrevious, hasher: deps.hasher, idGen: deps.idGen,
  })
  if (!reused) return null
  return {
    ...baseWork, status: reused.page.status, failureReason: reused.page.failureReason ?? null,
    itemsDropped: reused.page.itemsDropped, warnings: reused.page.warnings, reusedPage: reused.page, freshItems: [],
  }
}

async function prepareSinglePage(
  params: PagePrepContext,
): Promise<{ readonly work: PreparedPageWork; readonly reused: boolean; readonly calledGateway: boolean }> {
  const { deps, input, pdfPath, rendered, pageText, pageSize } = params
  const jpegBytes = new Uint8Array(readFileSync(rendered.jpegPath))
  const renderSha256 = deps.hasher.sha256(jpegBytes)
  const baseWork = { pageNo: rendered.page, widthPt: pageSize?.w ?? null, heightPt: pageSize?.h ?? null, pageText, jpegPath: rendered.jpegPath, jpegBytes, renderSha256 }

  if (pageText.trim().length === 0 && isBlankGray(pageText, await deps.pdf.renderPageGrayPixels(pdfPath, rendered.page))) {
    return { reused: false, calledGateway: false, work: { ...baseWork, status: "blank", failureReason: null, itemsDropped: 0, warnings: [], reusedPage: null, freshItems: [] } }
  }
  const reusedWork = await attemptReuseWork(params, baseWork)
  if (reusedWork) return { reused: true, calledGateway: false, work: reusedWork }

  // 3. Model vision call through gateway (NEVER holding blobs lease!)
  const modelOut = await callStage1Model({
    deps,
    input,
    jpegBytes,
    promptSha: params.promptSha,
    schemaSha: params.schemaSha,
    rendererVersion: params.rendererVersion,
    estimateMicros: params.estimateMicros,
  })
  const hasCharts = modelOut.items.some((item) => item.kind === "chart")
  const graphicBoxes =
    hasCharts && deps.pdf.extractPageGraphicBoxes
      ? await deps.pdf.extractPageGraphicBoxes(pdfPath, rendered.page)
      : null
  const filtered = filterChartsWithoutGraphics(modelOut.items, graphicBoxes)
  const hasTables = filtered.items.some((item) => item.kind === "table")
  const wordBoxes =
    hasTables && deps.pdf.extractPageWordBoxes
      ? await deps.pdf.extractPageWordBoxes(pdfPath, rendered.page)
      : null
  const refined = refineStage1Tables(filtered.items, wordBoxes)
  const warnings: CanonicalWarning[] = modelOut.warnings.map((w) => ({ ...w, pageNo: rendered.page }))
  const freshItems = await buildFreshItems({ ctx: params, items: refined.items })
  return {
    reused: false,
    calledGateway: true,
    work: {
      ...baseWork,
      status: modelOut.status,
      failureReason: modelOut.failureReason,
      itemsDropped: modelOut.dropped + filtered.dropped + refined.dropped,
      warnings,
      reusedPage: null,
      freshItems,
    },
  }
}

interface LoopParams {
  readonly deps: Stage1Deps
  readonly input: ExtractVersionInput
  readonly scope: WorkspaceScope
  readonly ctxRow: VersionExtractContextRow
  readonly pdfPath: string
  readonly cropsDir: string
  readonly pagesToRun: readonly number[]
  readonly renderedByPage: ReadonlyMap<number, RenderedPageFile>
  readonly textPages: readonly string[]
  readonly pageSizes: ReadonlyMap<number, PageSize>
  readonly routeInfo: ReturnType<typeof resolveStage1RouteInfo>
  readonly force: boolean
  readonly unclaimedPrevious: PreviousItemRef[]
  readonly isLiveRetry: boolean
  readonly totalPages: number
  readonly initialDoneCount: number
  readonly onLivePageCommitted?: () => void
}

async function preparePageIfRendered(
  params: LoopParams,
  pageNo: number,
): Promise<{ readonly kind: "skip" } | { readonly kind: "budget" } | { readonly kind: "ok"; readonly work: PreparedPageWork; readonly reused: boolean; readonly calledGateway: boolean }> {
  const rendered = params.renderedByPage.get(pageNo)
  if (!rendered) return { kind: "skip" }
  try {
    const res = await prepareSinglePage({
      deps: params.deps, input: params.input, scope: params.scope, pdfPath: params.pdfPath,
      cropsDir: params.cropsDir, rendered, pageText: params.textPages[pageNo - 1] ?? "",
      pageSize: params.pageSizes.get(pageNo), extractorFingerprint: params.routeInfo.extractorFingerprint,
      routePolicyVersion: params.routeInfo.decision.tableVersion, promptSha: params.routeInfo.promptSha,
      schemaSha: params.routeInfo.schemaSha, rendererVersion: params.routeInfo.rendererVersion,
      estimateMicros: params.routeInfo.estimateMicros, force: params.force, unclaimedPrevious: params.unclaimedPrevious,
    })
    return { kind: "ok", ...res }
  } catch (err) {
    if (err instanceof Stage1BudgetExceededError) return { kind: "budget" }
    throw err
  }
}

async function isExtractionCanceled(deps: Stage1Deps, input: ExtractVersionInput): Promise<boolean> {
  return input.signal.aborted || deps.store.isJobCancelRequested(input.workspaceId, input.jobId)
}

async function runPageExtractionLoop(
  params: LoopParams,
): Promise<{
  readonly pagesProcessed: number
  readonly pagesCommitted: number
  readonly pagesReused: number
  readonly gatewayCalls: number
  readonly stopped: "none" | "canceled" | "budget"
}> {
  const { deps, input, scope, ctxRow, routeInfo, isLiveRetry } = params
  const batchCommitSize = deps.batchCommitSize ?? DEFAULT_BLOB_COMMIT_BATCH_SIZE
  const pendingBatch: PreparedPageWork[] = []
  const counts = { pagesProcessed: 0, pagesCommitted: 0, pagesReused: 0, gatewayCalls: 0 }
  let stopped: "none" | "canceled" | "budget" = "none"

  const flushBatch = async () => {
    counts.pagesCommitted += await commitPageBatchUnderLease({
      deps, scope, leaseOwner: input.leaseOwner, documentId: ctxRow.documentId,
      documentVersionId: ctxRow.documentVersionId, batch: pendingBatch.splice(0, pendingBatch.length),
      extractorFingerprint: routeInfo.extractorFingerprint, routePolicyVersion: routeInfo.decision.tableVersion,
      isLiveRetry, onLivePageCommitted: params.onLivePageCommitted,
    })
  }

  for (const pageNo of params.pagesToRun) {
    if (await isExtractionCanceled(deps, input)) { stopped = "canceled"; break }
    const step = await preparePageIfRendered(params, pageNo)
    if (step.kind === "budget") { stopped = "budget"; break }
    if (step.kind !== "ok") continue
    pendingBatch.push(step.work)
    counts.pagesProcessed += 1
    counts.pagesReused += Number(step.reused)
    counts.gatewayCalls += Number(step.calledGateway)
    if (step.work.status === "partial" || step.work.status === "refused" || step.work.status === "failed") {
      await input.onWarning?.({ page: step.work.pageNo, code: step.work.failureReason ?? step.work.status })
    }
    await input.onProgress?.({ done: params.initialDoneCount + counts.pagesProcessed, total: params.totalPages })
    if (pendingBatch.length >= batchCommitSize) await flushBatch()
  }
  await flushBatch()
  return { ...counts, stopped }
}

export async function runStage1ExtractVersion(
  deps: Stage1Deps,
  input: ExtractVersionInput,
  options: { readonly targetPages?: readonly number[]; readonly force?: boolean } = {},
): Promise<ExtractVersionOutcome> {
  const scope: WorkspaceScope = { workspaceId: input.workspaceId, actor: { kind: "system", component: "worker" }, requestId: input.jobId }
  const ctxRow = await deps.store.loadVersionContext(input.workspaceId, input.documentVersionId)
  if (!ctxRow) throw Object.assign(new Error(`Version ${input.documentVersionId} not found`), { code: "not_found", retryable: false })

  const isLiveRetry = ctxRow.state === "published"
  const routeInfo = resolveStage1RouteInfo(deps, input.workspaceId, input.jobId)
  if (!isLiveRetry) {
    await deps.store.markVersionExtracting({
      workspaceId: input.workspaceId, documentVersionId: ctxRow.documentVersionId,
      inboxItemId: input.inboxItemId ?? ctxRow.inboxItemId, extractorFingerprint: routeInfo.extractorFingerprint,
      nowIso: deps.clock.now().toISOString(),
    })
  }

  const jobTmpDir = path.join(deps.dataRoot, "tmp", input.jobId)
  const pdfPath = path.join(jobTmpDir, "source.pdf")
  mkdirSync(jobTmpDir, { recursive: true })
  let totalPageCount = 0
  const commitCounter = { count: 0 }
  try {
    await writeBlobToFile({ blobs: deps.blobs, scope, sha256: ctxRow.pdfSha256, destPath: pdfPath })
    const info = await deps.pdf.preflight(pdfPath)
    totalPageCount = info.pageCount
    const textPages = await deps.pdf.extractText(pdfPath)
    const existingStaged = await deps.store.listStagedPages(input.workspaceId, ctxRow.documentVersionId)
    const completedSet = new Set(existingStaged.filter((p) => p.status === "ok" || p.status === "blank" || p.status === "partial" || p.status === "refused").map((p) => p.pageNo))
    const allPages = Array.from({ length: info.pageCount }, (_, i) => i + 1)
    const pagesToRun = options.targetPages ?? (isLiveRetry ? allPages : allPages.filter((p) => !completedSet.has(p)))
    const pagesToRunSet = new Set(pagesToRun)
    let prevItems: readonly PreviousItemRef[] = []
    if (isLiveRetry) {
      prevItems = (await deps.store.listPreviousLiveItems(input.workspaceId, ctxRow.documentVersionId)).filter((p) => pagesToRunSet.has(p.pageNo))
    } else if (ctxRow.previousPublishedVersionId) {
      prevItems = await deps.store.listPreviousLiveItems(input.workspaceId, ctxRow.previousPublishedVersionId)
    }
    const claimedIds = isLiveRetry ? new Set<string>() : new Set(await deps.store.listClaimedItemIds(input.workspaceId, ctxRow.documentVersionId))
    const renderedByPage = await renderTargetPages({ deps, input, ctxRow, pdfPath, jobTmpDir, totalPages: info.pageCount, targetPages: options.targetPages, pagesToRun })
    const loopRes = await runPageExtractionLoop({
      deps, input, scope, ctxRow, pdfPath, cropsDir: path.join(jobTmpDir, "crops"), pagesToRun, renderedByPage,
      textPages, pageSizes: info.pageSizes, routeInfo, force: options.force === true || isLiveRetry,
      unclaimedPrevious: prevItems.filter((p) => !claimedIds.has(p.itemId)), isLiveRetry,
      totalPages: options.targetPages ? options.targetPages.length : info.pageCount,
      initialDoneCount: options.targetPages || isLiveRetry ? 0 : completedSet.size,
      onLivePageCommitted: () => { commitCounter.count += 1 },
    })
    return await finishVersionExtraction({ deps, input, scope, ctxRow, totalPages: info.pageCount, routeInfo, isLiveRetry, loopRes })
  } catch (err) {
    if (isLiveRetry && commitCounter.count > 0 && totalPageCount > 0) {
      try {
        await buildAndFinalizeManifest({
          deps, scope, leaseOwner: input.leaseOwner, ctxRow, totalPages: totalPageCount,
          extractorFingerprint: routeInfo.extractorFingerprint, routePolicyVersion: routeInfo.decision.tableVersion,
          rendererVersion: routeInfo.rendererVersion, isLiveRetry: true,
        })
      } catch {
        // Best-effort manifest refresh on unwind so the primary error is not masked.
      }
    }
    if (
      !isLiveRetry &&
      err instanceof GatewayError &&
      (err.code === "capability_unavailable" || err.code === "policy")
    ) {
      await deps.store.markVersionFailed?.({
        workspaceId: input.workspaceId,
        documentVersionId: ctxRow.documentVersionId,
        inboxItemId: input.inboxItemId ?? ctxRow.inboxItemId,
        nowIso: deps.clock.now().toISOString(),
      })
    }
    throw err
  } finally {
    rmSync(jobTmpDir, { recursive: true, force: true })
  }
}

export function runStage1ExtractPages(
  deps: Stage1Deps,
  input: ExtractPagesInput,
): Promise<ExtractVersionOutcome> {
  const targetPages = input.pages
  return runStage1ExtractVersion(deps, input, { targetPages, force: input.force ?? true })
}
