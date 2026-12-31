import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { buildAndFinalizeManifest, commitPageBatchUnderLease } from "../../../core/application/extraction-cache/stage1-commit"
import { finishVersionExtraction, renderTargetPages } from "../../../core/application/extraction-cache/stage1-io"
import type { Stage1Deps, VersionExtractContextRow } from "../../../core/application/extraction-cache/stage1-types"
import { createStage1IngestJobsService } from "../../../core/application/ingest/jobs"
import { tryReuseCachedPage } from "../../../core/application/ingest/reuse"
import type { Id } from "../../../core/domain/ids"

const FIXED_CLOCK = { now: () => new Date("2026-12-24T12:00:00.000Z") }
const WS_ID: Id<"ws"> = "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const DOC_ID: Id<"doc"> = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const DV_ID: Id<"dv"> = "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const JOB_ID: Id<"job"> = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const UP_ID: Id<"up"> = "up_01ARZ3NDEKTSV4RRFFQ69G5FAV"

const BASE_CTX_ROW: VersionExtractContextRow = {
  documentId: DOC_ID,
  documentVersionId: DV_ID,
  versionNo: 1,
  pdfSha256: "a".repeat(64),
  pageCount: 2,
  state: "extracting",
  budgetMicros: 500_000,
  inboxItemId: UP_ID,
  previousPublishedVersionId: null,
}

function makeDeps(overrides: { readonly finalState?: "staged" | "failed" } = {}): Stage1Deps {
  const idGen = createNodeIdGen(FIXED_CLOCK)
  const fakeLease = { name: "blobs" as const, ownerId: "o", epoch: 1, acquiredAt: "2026-12-24T12:00:00.000Z", expiresAt: "2026-12-24T12:05:00.000Z" }
  return {
    dataRoot: "/tmp",
    privacyLevel: "no_train",
    store: {
      cache: { findReusableArtifact: () => Promise.resolve(null) },
      loadVersionContext: () => Promise.resolve(BASE_CTX_ROW),
      listPreviousLiveItems: () => Promise.resolve([]),
      listStagedPages: () => Promise.resolve([]),
      listClaimedItemIds: () => Promise.resolve([]),
      isJobCancelRequested: () => Promise.resolve(false),
      markVersionExtracting: () => Promise.resolve(),
      markVersionNeedsReview: () => Promise.resolve(),
      recordPageAssets: () => Promise.resolve(),
      clearPageItemsForRetry: () => Promise.resolve(),
      upsertLiveRetryPage: () => Promise.resolve(),
      updatePublishedManifest: () => Promise.resolve(),
      enqueuePublishVersion: () => Promise.resolve(JOB_ID),
      findOtherPublishedByPdfSha: () => Promise.resolve(null),
      markDuplicateAtPublishInTx: () => Promise.resolve(),
    },
    ingestStore: { transitionInboxState: () => Promise.resolve() } as unknown as Stage1Deps["ingestStore"],
    blobs: {
      put: (_s, _l, bytes) => Promise.resolve({ workspaceId: WS_ID, sha256: nodeHasher.sha256(bytes as Uint8Array), sizeBytes: 10, mime: "application/json" }),
      get: () => Promise.reject(new Error("unused")),
      exists: () => Promise.resolve(false),
      deleteUnreferenced: () => Promise.resolve({ deleted: 0, kept: 0 }),
    },
    gateway: { route: () => ({} as never), call: () => Promise.reject(new Error("unused")) },
    usageMeter: {} as Stage1Deps["usageMeter"],
    publish: {
      stagePage: () => Promise.resolve({ artifactId: null, pageBlobSha256: "b".repeat(64) }),
      finalizeStaging: () => Promise.resolve({ state: overrides.finalState ?? "staged", manifestSha256: "c".repeat(64) }),
      publishVersion: () => Promise.resolve({ status: "blocked" as const, blockers: [] }),
      getDisplayState: () => Promise.resolve("staged" as const),
    } as unknown as Stage1Deps["publish"],
    pdf: {
      preflight: () => Promise.reject(new Error("unused")),
      renderPages: () => Promise.resolve([]),
      extractText: () => Promise.resolve([]),
      renderPageGrayPixels: () => Promise.resolve(null),
    },
    sandbox: {} as Stage1Deps["sandbox"],
    clock: FIXED_CLOCK,
    hasher: nodeHasher,
    idGen,
    withBlobsLease: (_o, fn) => fn(fakeLease),
  }
}

describe("extraction/stage1-jobs-commit", () => {
  it("handles empty batch commit, pending manifest pages, failed finishVersionExtraction, and empty renderTargetPages", async () => {
    const scope = { workspaceId: WS_ID, actor: { kind: "system" as const, component: "worker" }, requestId: JOB_ID }
    const deps = makeDeps({ finalState: "failed" })

    await commitPageBatchUnderLease({
      deps, scope, leaseOwner: "o", documentId: DOC_ID, documentVersionId: DV_ID,
      batch: [], extractorFingerprint: "fp", routePolicyVersion: "1", isLiveRetry: false,
    })

    const fin = await buildAndFinalizeManifest({
      deps, scope, leaseOwner: "o", ctxRow: BASE_CTX_ROW, totalPages: 2,
      extractorFingerprint: "fp", routePolicyVersion: "1", rendererVersion: "poppler-v1", isLiveRetry: false,
    })
    expect(fin.state).toBe("failed")

    const emptyRendered = await renderTargetPages({
      deps,
      input: { workspaceId: WS_ID, jobId: JOB_ID, leaseOwner: "o", documentId: DOC_ID, documentVersionId: DV_ID, signal: new AbortController().signal },
      ctxRow: BASE_CTX_ROW, pdfPath: "/tmp/a.pdf", jobTmpDir: "/tmp/j", totalPages: 2, targetPages: undefined, pagesToRun: [],
    })
    expect(emptyRendered.size).toBe(0)

    const failedOut = await finishVersionExtraction({
      deps,
      input: { workspaceId: WS_ID, jobId: JOB_ID, leaseOwner: "o", documentId: DOC_ID, documentVersionId: DV_ID, signal: new AbortController().signal },
      scope, ctxRow: BASE_CTX_ROW, totalPages: 2,
      routeInfo: { decision: { tableVersion: "1" } as never, promptSha: "a", schemaSha: "b", rendererVersion: "v1", extractorFingerprint: "fp", estimateMicros: 100 },
      isLiveRetry: false,
      loopRes: { pagesProcessed: 2, pagesReused: 0, gatewayCalls: 2, stopped: "none" },
    })
    expect(failedOut.status).toBe("failed")
  })

  it("handles env-var soak crash injection, missing version on publish, blocked publish, and forced cache bypass", async () => {
    const deps = makeDeps()
    const svc = createStage1IngestJobsService({
      stage1: deps,
      ingest: {
        store: deps.ingestStore,
        runPreflightJob: () => Promise.resolve({ kind: "duplicate" as const, duplicateOfDocumentId: DOC_ID }),
      } as unknown as Parameters<typeof createStage1IngestJobsService>[0]["ingest"],
      publish: deps.publish,
      jobs: { enqueue: () => Promise.reject(new Error("unused")) } as unknown as Parameters<typeof createStage1IngestJobsService>[0]["jobs"],
      clock: FIXED_CLOCK,
    })

    const jobCtx = { workspaceId: WS_ID, jobId: JOB_ID, attempt: 1, leaseOwner: "o", signal: new AbortController().signal }
    process.env.CS_SOAK_CRASH_JOB_TYPE = "ingest.preflight"
    try {
      await expect(
        svc.runPreflight(jobCtx, { inboxItemId: UP_ID, pageCount: 1, sandboxLevel: "limited", estimate: {} as never }),
      ).rejects.toThrow("Injected soak crash")
    } finally {
      delete process.env.CS_SOAK_CRASH_JOB_TYPE
    }

    const dupPre = await svc.runPreflight(jobCtx, { inboxItemId: UP_ID, pageCount: 1, sandboxLevel: "limited", estimate: {} as never })
    expect(dupPre.kind).toBe("duplicate")

    const blockedPub = await svc.runPublishVersion(jobCtx, { documentId: DOC_ID, documentVersionId: DV_ID })
    expect(blockedPub.status).toBe("blocked")

    const missingSvc = createStage1IngestJobsService({
      stage1: { ...deps, store: { ...deps.store, loadVersionContext: () => Promise.resolve(null) } },
      ingest: { store: deps.ingestStore } as unknown as Parameters<typeof createStage1IngestJobsService>[0]["ingest"],
      publish: deps.publish,
      jobs: {} as Parameters<typeof createStage1IngestJobsService>[0]["jobs"],
      clock: FIXED_CLOCK,
    })
    await expect(missingSvc.runPublishVersion(jobCtx, { documentId: DOC_ID, documentVersionId: DV_ID })).rejects.toThrow("not found")

    const reused = await tryReuseCachedPage({
      cacheStore: deps.store.cache, blobs: deps.blobs,
      scope: { workspaceId: WS_ID, actor: { kind: "system", component: "worker" }, requestId: JOB_ID },
      documentId: DOC_ID, documentVersionId: DV_ID, pageNo: 1, widthPt: 612, heightPt: 792,
      hasText: false, textSha256: null, imageSha256: "a".repeat(64), renderSha256: "a".repeat(64),
      extractorFingerprint: "fp", routePolicyVersion: "1", force: true, unclaimedPrevious: [],
      hasher: nodeHasher, idGen: deps.idGen,
    })
    expect(reused).toBeNull()
  })

  it("skips redundant blob puts for already-stored page image and text blobs while putting missing ones", async () => {
    const scope = { workspaceId: WS_ID, actor: { kind: "system" as const, component: "worker" }, requestId: JOB_ID }
    const existingImg = new Uint8Array([1, 2, 3])
    const existingImgSha = nodeHasher.sha256(existingImg)
    const existingText = "cached page text"
    const existingTextSha = nodeHasher.sha256(new TextEncoder().encode(existingText))
    const freshImg = new Uint8Array([4, 5, 6])
    const freshImgSha = nodeHasher.sha256(freshImg)
    const freshText = "new page text"
    const freshTextSha = nodeHasher.sha256(new TextEncoder().encode(freshText))

    const existingShas = new Set<string>([existingImgSha, existingTextSha])
    const putShas: string[] = []
    const stagedPages: { readonly pageNo: number; readonly imageSha256: string | null | undefined; readonly textSha256: string | null | undefined }[] = []

    const base = makeDeps()
    const putBlob: Stage1Deps["blobs"]["put"] = (...args) => {
      const [, , body, opts] = args
      const bytes = body as Uint8Array
      const sha = nodeHasher.sha256(bytes)
      putShas.push(sha)
      existingShas.add(sha)
      return Promise.resolve({ workspaceId: WS_ID, sha256: sha, sizeBytes: bytes.byteLength, mime: opts.mime })
    }
    const stagePage: Stage1Deps["publish"]["stagePage"] = (_s, _l, page) => {
      stagedPages.push({ pageNo: page.pageNo, imageSha256: page.imageSha256, textSha256: page.textSha256 })
      return Promise.resolve({ artifactId: null, blobSha256: "b".repeat(64), itemCount: 0 })
    }
    const deps: Stage1Deps = {
      ...base,
      blobs: {
        ...base.blobs,
        exists: (_s, sha) => Promise.resolve(existingShas.has(sha)),
        put: putBlob,
      },
      publish: {
        ...base.publish,
        stagePage,
      },
    }

    await commitPageBatchUnderLease({
      deps,
      scope,
      leaseOwner: "o",
      documentId: DOC_ID,
      documentVersionId: DV_ID,
      extractorFingerprint: "fp",
      routePolicyVersion: "1",
      isLiveRetry: false,
      batch: [
        {
          pageNo: 1, widthPt: 612, heightPt: 792, pageText: existingText, jpegPath: "/tmp/p1.jpg",
          jpegBytes: existingImg, renderSha256: existingImgSha, status: "ok", failureReason: null,
          itemsDropped: 0, warnings: [], reusedPage: null, freshItems: [],
        },
        {
          pageNo: 2, widthPt: 612, heightPt: 792, pageText: freshText, jpegPath: "/tmp/p2.jpg",
          jpegBytes: freshImg, renderSha256: freshImgSha, status: "ok", failureReason: null,
          itemsDropped: 0, warnings: [], reusedPage: null, freshItems: [],
        },
      ],
    })

    expect(putShas).toEqual([freshImgSha, freshTextSha])
    expect(stagedPages).toEqual([
      { pageNo: 1, imageSha256: existingImgSha, textSha256: existingTextSha },
      { pageNo: 2, imageSha256: freshImgSha, textSha256: freshTextSha },
    ])
  })
})
