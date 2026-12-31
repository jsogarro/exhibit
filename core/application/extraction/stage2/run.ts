import { mkdirSync, rmSync } from "node:fs"
import * as path from "node:path"

import { CanonicalPageSchema, type CanonicalItem, type CanonicalPage } from "../../../domain/canonical/page.schema"
import type { Id } from "../../../domain/ids"
import { buildAndFinalizeManifest } from "../../extraction-cache/stage1-commit"
import { writeBlobToFile } from "../../extraction-cache/stage1-io"
import { resolveStage1RouteInfo } from "../../extraction-cache/stage1-model"
import type { Stage1Deps, StagedPageRecord, VersionExtractContextRow } from "../../extraction-cache/stage1-types"
// Same cap stage 1 uses for page blobs.
const MAX_ASSET_BYTES = 64 * 1024 * 1024
import type { WorkspaceScope } from "../../ports/catalog"
import { Stage2BudgetExceededError, STAGE1_PENDING_METHOD, STAGE2_POLICY_METHOD, type createStage2Extractor, type Stage2ItemContext } from "./extract-item"

// Stage 2 reuses the stage-1 share principal: it reserves against the same extract job and its budget.
const JOB_PRINCIPAL_LINK = "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV"

export interface Stage2RunInput {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly leaseOwner: string
  readonly documentVersionId: Id<"dv">
  readonly signal: AbortSignal
  // A targeted retry names its pages; otherwise every staged page with pending items runs.
  readonly pages?: readonly number[]
}

export interface Stage2RunResult {
  readonly status: "done" | "budget" | "canceled"
  readonly itemsExtracted: number
  readonly policyStops: number
}

interface StageRun {
  readonly stage1: Stage1Deps
  readonly extractor: ReturnType<typeof createStage2Extractor>
  readonly input: Stage2RunInput
  readonly scope: WorkspaceScope
  readonly ctxRow: VersionExtractContextRow
  readonly live: boolean
  readonly tmpDir: string
  readonly pdfPath: string
  readonly itemCtx: Stage2ItemContext
}

type ItemOutcome =
  | { readonly kind: "done"; readonly item: CanonicalItem }
  | { readonly kind: "policy" }
  | { readonly kind: "budget" }

interface PageResult {
  readonly items: CanonicalItem[]
  extracted: number
  policyStops: number
  status: Stage2RunResult["status"]
}

async function readPage(stage1: Stage1Deps, scope: WorkspaceScope, sha256: string): Promise<CanonicalPage> {
  const stream = await stage1.blobs.get(scope, { workspaceId: scope.workspaceId, sha256, sizeBytes: 0, mime: "application/json" }, { verify: true })
  return CanonicalPageSchema.parse(JSON.parse(await new Response(stream).text()))
}

async function restage(run: StageRun, page: CanonicalPage): Promise<void> {
  const { stage1, scope } = run
  await stage1.withBlobsLease(run.input.leaseOwner, async (lease) => {
    if (!run.live) {
      await stage1.publish.stagePage(scope, lease, page)
      return
    }
    const blob = await stage1.blobs.put(scope, lease, new TextEncoder().encode(JSON.stringify(page)), { mime: "application/json", maxBytes: MAX_ASSET_BYTES })
    await stage1.store.upsertLiveRetryPage({ workspaceId: scope.workspaceId, page, blobSha256: blob.sha256, artifactId: null, nowIso: stage1.clock.now().toISOString() })
  })
}

function buildItemContext(base: { readonly stage1: Stage1Deps; readonly input: Stage2RunInput; readonly scope: WorkspaceScope; readonly pdfPath: string }): Stage2ItemContext {
  const { stage1, input, scope } = base
  return {
    workspaceId: input.workspaceId, jobId: input.jobId, pdfPath: base.pdfPath, signal: input.signal,
    reserve: async (task, micros) => {
      const res = await stage1.usageMeter.reserve({ kind: "share", linkId: JOB_PRINCIPAL_LINK, workspaceId: input.workspaceId }, input.jobId, task, micros)
      if (!res.ok) throw new Stage2BudgetExceededError(`Job budget exceeded during stage 2 (remaining ${String(res.remainingMicros)} micros)`)
      return res.reservation
    },
    loadCrop: async (sha256: string) => {
      const stream = await stage1.blobs.get(scope, { workspaceId: input.workspaceId, sha256, sizeBytes: 0, mime: "image/jpeg" })
      return new Uint8Array(await new Response(stream).arrayBuffer())
    },
  }
}

async function prepareRun(deps: { readonly stage1: Stage1Deps; readonly extractor: StageRun["extractor"] }, input: Stage2RunInput): Promise<{ run: StageRun; staged: readonly StagedPageRecord[] }> {
  const { stage1, extractor } = deps
  const scope: WorkspaceScope = { workspaceId: input.workspaceId, actor: { kind: "system", component: "worker" }, requestId: input.jobId }
  const ctxRow = await stage1.store.loadVersionContext(input.workspaceId, input.documentVersionId)
  if (!ctxRow) throw Object.assign(new Error(`Version ${input.documentVersionId} not found`), { code: "not_found", retryable: false })
  const wanted = input.pages === undefined ? null : new Set(input.pages)
  const staged = (await stage1.store.listStagedPages(input.workspaceId, input.documentVersionId))
    .filter((p) => p.blobSha256 !== null && p.itemCount > 0 && (wanted === null || wanted.has(p.pageNo)))
  const tmpDir = path.join(stage1.dataRoot, "tmp", `${input.jobId}-stage2`)
  const pdfPath = path.join(tmpDir, "source.pdf")
  const run: StageRun = {
    stage1, extractor, input, scope, ctxRow, tmpDir,
    live: ctxRow.state === "published",
    pdfPath,
    itemCtx: buildItemContext({ stage1, input, scope, pdfPath }),
  }
  return { run, staged }
}

async function writePdf(run: StageRun): Promise<void> {
  mkdirSync(run.tmpDir, { recursive: true })
  await writeBlobToFile({ blobs: run.stage1.blobs, scope: run.scope, sha256: run.ctxRow.pdfSha256, destPath: run.pdfPath })
}

async function extractOne(run: StageRun, item: CanonicalItem): Promise<ItemOutcome> {
  try {
    const next = await run.extractor.extractItem(run.itemCtx, item)
    // A policy stop is not persisted: the item stays pending, so a later run with a route row extracts it.
    return next.extractionMethod === STAGE2_POLICY_METHOD ? { kind: "policy" } : { kind: "done", item: next }
  } catch (err) {
    if (!(err instanceof Stage2BudgetExceededError)) throw err
    return { kind: "budget" }
  }
}

async function isCanceled(run: StageRun): Promise<boolean> {
  return run.input.signal.aborted || (await run.stage1.store.isJobCancelRequested(run.input.workspaceId, run.input.jobId))
}

async function extractPageItems(run: StageRun, page: CanonicalPage): Promise<PageResult> {
  const items = [...page.items]
  const result: PageResult = { items, extracted: 0, policyStops: 0, status: "done" }
  for (const [i, item] of items.entries()) {
    if (await isCanceled(run)) {
      result.status = "canceled"
      break
    }
    const out = await extractOne(run, item)
    if (out.kind === "budget") {
      result.status = "budget"
      break
    }
    if (out.kind === "policy") {
      result.policyStops += 1
      continue
    }
    items[i] = out.item
    result.extracted += Number(out.item !== item)
  }
  return result
}

async function processPages(run: StageRun, staged: readonly StagedPageRecord[]): Promise<Stage2RunResult> {
  const totals = { status: "done" as Stage2RunResult["status"], itemsExtracted: 0, policyStops: 0 }
  let pdfWritten = false
  for (const rec of staged) {
    const page = await readPage(run.stage1, run.scope, rec.blobSha256 ?? "")
    if (!page.items.some((i) => i.extractionMethod === STAGE1_PENDING_METHOD)) continue
    if (!pdfWritten) {
      await writePdf(run)
      pdfWritten = true
    }
    const res = await extractPageItems(run, page)
    totals.itemsExtracted += res.extracted
    totals.policyStops += res.policyStops
    totals.status = res.status
    if (res.extracted > 0) await restage(run, { ...page, items: res.items })
    if (res.status !== "done") break
  }
  return totals
}

async function finalizeManifest(run: StageRun, stagedCount: number): Promise<void> {
  const { input, ctxRow } = run
  const routeInfo = resolveStage1RouteInfo(run.stage1, input.workspaceId, input.jobId)
  await buildAndFinalizeManifest({
    deps: run.stage1, scope: run.scope, leaseOwner: input.leaseOwner, ctxRow, totalPages: ctxRow.pageCount ?? stagedCount,
    extractorFingerprint: routeInfo.extractorFingerprint, routePolicyVersion: routeInfo.decision.tableVersion,
    rendererVersion: routeInfo.rendererVersion, isLiveRetry: run.live,
  })
}

export function createStage2Runner(deps: { readonly stage1: Stage1Deps; readonly extractor: ReturnType<typeof createStage2Extractor> }) {
  return async function runStage2ForVersion(input: Stage2RunInput): Promise<Stage2RunResult> {
    const { run, staged } = await prepareRun(deps, input)
    try {
      const totals = await processPages(run, staged)
      if (totals.itemsExtracted > 0 && totals.status === "done") await finalizeManifest(run, staged.length)
      return totals
    } finally {
      rmSync(run.tmpDir, { recursive: true, force: true })
    }
  }
}
