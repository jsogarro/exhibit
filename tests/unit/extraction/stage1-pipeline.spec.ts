import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { parseOpenRouterResponse } from "../../../core/adapters/gateway-openrouter/wire"
import { nodeHasher } from "../../../core/adapters/hash"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { isBlankGray } from "../../../core/application/extraction-cache/stage1-io"
import { callStage1Model, extractChatTextAndFinish } from "../../../core/application/extraction-cache/stage1-model"
import type { Stage1Deps } from "../../../core/application/extraction-cache/stage1-types"
import { createVersionControlService, type VersionControlStore, type VersionControlTarget } from "../../../core/application/ingest/budget"
import { cropItemSandboxed } from "../../../core/application/ingest/crops"
import { createItemReadService } from "../../../core/application/items/resolve"
import type { Principal } from "../../../core/application/local/principal"
import { GatewayError, type TransportRequest } from "../../../core/application/ports/gateway"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import type { Id } from "../../../core/domain/ids"
import { canonicalDataHash, matchItemsExact } from "../../../core/domain/matching/items"

const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

const FIXED_CLOCK = { now: () => new Date("2026-12-24T12:00:00.000Z") }
const WS_ID: Id<"ws"> = "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const DOC_ID: Id<"doc"> = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const DV_ID: Id<"dv"> = "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const JOB_ID: Id<"job"> = "job_01ARZ3NDEKTSV4RRFFQ69G5FAV"
const USR_ID: Id<"usr"> = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV"

function makeStubStage1Deps(callImpl: Stage1Deps["gateway"]["call"]): Stage1Deps {
  const idGen = createNodeIdGen(FIXED_CLOCK)
  const meter = createUsageMeter({ store: createMemoryUsageStore(), clock: FIXED_CLOCK, idGen })
  return {
    dataRoot: os.tmpdir(),
    privacyLevel: "no_train",
    store: {} as Stage1Deps["store"],
    ingestStore: {} as Stage1Deps["ingestStore"],
    blobs: {} as Stage1Deps["blobs"],
    gateway: { route: () => ({} as never), call: callImpl },
    usageMeter: meter,
    publish: {} as Stage1Deps["publish"],
    pdf: {} as Stage1Deps["pdf"],
    sandbox: {} as Stage1Deps["sandbox"],
    clock: FIXED_CLOCK,
    hasher: nodeHasher,
    idGen,
    withBlobsLease: () => Promise.reject(new Error("unused")),
  }
}

function makeVersionControlStore(target: VersionControlTarget | null): VersionControlStore {
  return {
    getVersionTarget: () => Promise.resolve(target),
    enqueueRetryInTx: () => Promise.resolve(JOB_ID),
    cancelVersionJobsInTx: () => Promise.resolve(1),
    reapproveVersionInTx: () => Promise.resolve(JOB_ID),
  }
}

describe("extraction/stage1-pipeline-edges", () => {
  it("feeds a real OpenRouter chat completion through parseOpenRouterResponse into stage 1 and preserves items and finish_reason", async () => {
    const baseReq: TransportRequest = {
      task: "extract.page.detect",
      model: "google/gemini-2.5-flash-lite",
      ruleId: "extract-page-detect-v1",
      rowVersion: "v1",
      tableVersion: "t1",
      privacy: "no_train",
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: false },
      params: { temperature: 0, maxOutputTokens: 4096 },
      payload: { kind: "chat", messages: [{ role: "user", content: "Detect" }] },
      inputSha256: "a".repeat(64),
      cacheKey: "b".repeat(64),
      hopIndex: 0,
    }
    const baseInput = {
      workspaceId: WS_ID, jobId: JOB_ID, leaseOwner: "o", documentId: DOC_ID, documentVersionId: DV_ID,
      signal: new AbortController().signal,
    }
    const callParams = { input: baseInput, jpegBytes: new Uint8Array([1, 2]), promptSha: "a".repeat(64), schemaSha: "b".repeat(64), rendererVersion: "v1", estimateMicros: 100 }

    const okBody = {
      id: "gen-real-stage1-1",
      model: "google/gemini-2.5-flash-lite",
      provider: "Google",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: JSON.stringify({
              items: [
                {
                  kind: "chart",
                  title: "GDP Growth 2026",
                  title_printed: true,
                  summary: "Quarterly real GDP growth",
                  key_figures: ["2.4%"],
                  box_2d: [100, 120, 480, 860],
                },
              ],
            }),
          },
        },
      ],
      usage: { prompt_tokens: 420, completion_tokens: 95, cost: 0.0008 },
    }
    const parsedOk = await parseOpenRouterResponse(
      new Response(JSON.stringify(okBody), { status: 200, headers: { "content-type": "application/json" } }),
      baseReq,
      15,
    )
    expect(parsedOk.providerCostUsd).toBe(0.0008)
    expect(parsedOk.inputTokens).toBe(420)
    expect(parsedOk.outputTokens).toBe(95)
    expect(parsedOk.payload).toEqual({
      text: okBody.choices[0].message.content,
      finishReason: "STOP",
    })

    const stage1Ok = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse(parsedOk.payload), record: {} as never })),
    })
    expect(stage1Ok.status).toBe("ok")
    expect(stage1Ok.items).toHaveLength(1)
    expect(stage1Ok.items[0].title).toBe("GDP Growth 2026")
    expect(stage1Ok.items[0].kind).toBe("chart")

    // Truncated reply (OpenRouter finish_reason: "length") must surface as truncated
    const truncBody = {
      id: "gen-real-stage1-2",
      model: "google/gemini-2.5-flash-lite",
      choices: [{ finish_reason: "length", message: { role: "assistant", content: "{\"items\":[" } }],
      usage: { prompt_tokens: 400, completion_tokens: 4096, cost: 0.002 },
    }
    const parsedTrunc = await parseOpenRouterResponse(
      new Response(JSON.stringify(truncBody), { status: 200, headers: { "content-type": "application/json" } }),
      baseReq,
      15,
    )
    expect(parsedTrunc.payload).toEqual({ text: "{\"items\":[", finishReason: "MAX_TOKENS" })
    const stage1Trunc = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse(parsedTrunc.payload), record: {} as never })),
    })
    expect(stage1Trunc.status).toBe("failed")
    expect(stage1Trunc.failureReason).toBe("truncated")

    // Safety refusal (finish_reason: "content_filter", content: null) must surface as refused
    const safetyBody = {
      id: "gen-real-stage1-3",
      model: "google/gemini-2.5-flash-lite",
      choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: null } }],
      usage: { prompt_tokens: 400, completion_tokens: 0, cost: 0.0002 },
    }
    const parsedSafety = await parseOpenRouterResponse(
      new Response(JSON.stringify(safetyBody), { status: 200, headers: { "content-type": "application/json" } }),
      baseReq,
      15,
    )
    expect(parsedSafety.payload).toEqual({ text: undefined, finishReason: "SAFETY" })
    const stage1Safety = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse(parsedSafety.payload), record: {} as never })),
    })
    expect(stage1Safety.status).toBe("refused")
    expect(stage1Safety.failureReason).toBe("safety")
  })

  it("extractChatTextAndFinish and callStage1Model handle blocked, safety, truncated, malformed, schema_invalid, and provider_error", async () => {
    expect(extractChatTextAndFinish(null)).toEqual({ text: undefined, finishReason: undefined, blockReason: undefined })
    expect(extractChatTextAndFinish({ text: "hi", blockReason: "SAFETY" })).toEqual({
      text: "hi", finishReason: "STOP", blockReason: "SAFETY",
    })
    expect(extractChatTextAndFinish({ choices: [{ finish_reason: "content_filter", message: {} }] })).toEqual({
      text: undefined, finishReason: "SAFETY", blockReason: undefined,
    })

    const baseInput = {
      workspaceId: WS_ID, jobId: JOB_ID, leaseOwner: "o", documentId: DOC_ID, documentVersionId: DV_ID,
      signal: new AbortController().signal,
    }
    const callParams = { input: baseInput, jpegBytes: new Uint8Array([1, 2]), promptSha: "a".repeat(64), schemaSha: "b".repeat(64), rendererVersion: "v1", estimateMicros: 100 }

    const safetyOut = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse({ text: "", blockReason: "SAFETY" }), record: {} as never })),
    })
    expect(safetyOut.status).toBe("refused")

    const truncOut = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse({ choices: [{ finish_reason: "MAX_TOKENS", message: { content: "{" } }] }), record: {} as never })),
    })
    expect(truncOut.status).toBe("failed")
    expect(truncOut.failureReason).toBe("truncated")

    const badJsonOut = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps((_r, _p, parse) => Promise.resolve({ value: parse({ choices: [{ finish_reason: "stop", message: { content: "not-json" } }] }), record: {} as never })),
    })
    expect(badJsonOut.status).toBe("failed")
    expect(badJsonOut.failureReason).toBe("malformed_json")

    const schemaErrOut = await callStage1Model({
      ...callParams,
      deps: makeStubStage1Deps(() => Promise.reject(new GatewayError("schema_invalid", "bad schema"))),
    })
    expect(schemaErrOut.status).toBe("failed")

    await expect(
      callStage1Model({
        ...callParams,
        deps: makeStubStage1Deps(() => Promise.reject(new GatewayError("provider_error", "offline"))),
      }),
    ).rejects.toThrow("offline")
  })

  it("isBlankGray detects uniform blank pages and rejects text or high-variance pages", () => {
    expect(isBlankGray("some text", new Uint8Array([255, 255, 255]))).toBe(false)
    expect(isBlankGray("", null)).toBe(false)
    expect(isBlankGray("", new Uint8Array([]))).toBe(false)
    expect(isBlankGray("", new Uint8Array([255, 255, 254, 255]))).toBe(true)
    expect(isBlankGray("", new Uint8Array([0, 255, 0, 255]))).toBe(false)
  })

  it("cropItemSandboxed handles null args, successful crop, missing output, and sandbox error", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-crop-unit-"))
    tmpDirs.push(dir)
    const pagePath = path.join(dir, "page.jpg")
    const outPath = path.join(dir, "crop.jpg")
    writeFileSync(pagePath, "page")

    const noopSandbox = {
      level: "limited" as const,
      probe: () => Promise.resolve("limited" as const),
      exec: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0, sandboxLevel: "limited" as const }),
      execBuffer: () => Promise.resolve({ stdout: new Uint8Array(), stderr: "", exitCode: 0, sandboxLevel: "limited" as const }),
    }
    const rNull = await cropItemSandboxed({ sandbox: noopSandbox, pdfPath: "a.pdf", args: null, outPath, pagePath })
    expect(rNull).toEqual({ path: pagePath, isPageFallback: true })

    const rMissing = await cropItemSandboxed({ sandbox: noopSandbox, pdfPath: "a.pdf", args: ["-f", "1"], outPath, pagePath, timeoutMs: 5000 })
    expect(rMissing).toEqual({ path: pagePath, isPageFallback: true })

    const rFail = await cropItemSandboxed({
      sandbox: { ...noopSandbox, exec: () => Promise.reject(new Error("boom")) },
      pdfPath: "a.pdf", args: ["-f", "1"], outPath, pagePath,
    })
    expect(rFail).toEqual({ path: pagePath, isPageFallback: true })

    const rOk = await cropItemSandboxed({
      sandbox: {
        ...noopSandbox,
        exec: () => {
          writeFileSync(outPath, "cropped")
          return Promise.resolve({ stdout: "", stderr: "", exitCode: 0, sandboxLevel: "limited" as const })
        },
      },
      pdfPath: "a.pdf", args: ["-f", "1"], outPath, pagePath,
    })
    expect(rOk).toEqual({ path: outPath, isPageFallback: false })
  })

  it("createVersionControlService validates not_found, page range, state conflict, budget ceiling, and principals", async () => {
    const userPrincipal: Principal = { kind: "user", userId: USR_ID, workspaceId: WS_ID, role: "owner", via: "local" }
    const apiKeyPrincipal: Principal = { kind: "apiKey", keyId: "key_01ARZ3NDEKTSV4RRFFQ69G5FAV", userId: USR_ID, workspaceId: WS_ID, role: "owner", scopes: new Set(["write"]) }
    const sysPrincipal: Principal = { kind: "system", job: JOB_ID, actAs: userPrincipal }
    const sharePrincipal: Principal = { kind: "share", linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV", workspaceId: WS_ID }

    const missingSvc = createVersionControlService({ store: makeVersionControlStore(null), clock: FIXED_CLOCK, maxMicrosPerDocument: 1_000 })
    await expect(missingSvc.retry(userPrincipal, { documentId: DOC_ID, versionId: DV_ID }, { requestId: "r1" })).rejects.toThrow("not found")
    await expect(missingSvc.cancel(userPrincipal, { documentId: DOC_ID, versionId: DV_ID }, { requestId: "r2" })).rejects.toThrow("not found")
    await expect(missingSvc.reapprove(userPrincipal, { documentId: DOC_ID, versionId: DV_ID, budgetMicros: 500 }, { requestId: "r3" })).rejects.toThrow("not found")

    const publishedSvc = createVersionControlService({
      store: makeVersionControlStore({ documentId: DOC_ID, versionId: DV_ID, state: "published", pageCount: 3, publishBlockersJson: null, inboxItemId: null, budgetMicros: 500_000 }),
      clock: FIXED_CLOCK,
      maxMicrosPerDocument: 1_000,
    })
    await expect(publishedSvc.retry(userPrincipal, { documentId: DOC_ID, versionId: DV_ID, pages: [5] }, { requestId: "r4" })).rejects.toThrow("outside document page range")
    const wholeRetry = await publishedSvc.retry(userPrincipal, { documentId: DOC_ID, versionId: DV_ID }, { requestId: "r5" })
    expect(wholeRetry.pages).toBeNull()
    await expect(publishedSvc.reapprove(userPrincipal, { documentId: DOC_ID, versionId: DV_ID, budgetMicros: 500 }, { requestId: "r6" })).rejects.toThrow("not awaiting budget re-approval")

    const receivedSvc = createVersionControlService({
      store: makeVersionControlStore({ documentId: DOC_ID, versionId: DV_ID, state: "received", pageCount: 3, publishBlockersJson: null, inboxItemId: null, budgetMicros: null }),
      clock: FIXED_CLOCK,
      maxMicrosPerDocument: 1_000,
    })
    await expect(receivedSvc.retry(userPrincipal, { documentId: DOC_ID, versionId: DV_ID }, { requestId: "r6b" })).rejects.toMatchObject({ status: 409, code: "conflict" })
    await expect(receivedSvc.reapprove(userPrincipal, { documentId: DOC_ID, versionId: DV_ID, budgetMicros: 2_000 }, { requestId: "r7" })).rejects.toThrow("exceeds maximum")
    for (const p of [apiKeyPrincipal, sysPrincipal, sharePrincipal]) {
      const ok = await receivedSvc.reapprove(p, { documentId: DOC_ID, versionId: DV_ID, budgetMicros: 500 }, { requestId: "r8" })
      expect(ok.state).toBe("queued")
    }
  })

  it("createItemReadService and matching/items handle missing versions, mismatched itemId, and duplicate tie-breaking", async () => {
    const userPrincipal: Principal = { kind: "user", userId: USR_ID, workspaceId: WS_ID, role: "owner", via: "local" }
    const itemA: Id<"itm"> = "itm_01ARZ3NDEKTSV4RRFFQ69G5FA1"
    const itemB: Id<"itm"> = "itm_01ARZ3NDEKTSV4RRFFQ69G5FA2"
    const itvA: Id<"itv"> = "itv_01ARZ3NDEKTSV4RRFFQ69G5FA1"
    const resolved = {
      itemId: itemA, itemVersionId: itvA, documentId: DOC_ID, documentVersionId: DV_ID,
      documentTitle: "Doc", publisherName: null, seriesName: null, editionLabel: null, editionPeriod: null,
      pageNo: 1, ordinal: 0, kind: "chart" as const, title: "T", titlePrinted: true, summary: "S",
      status: "live" as const, cropSha256: null, pageImageSha256: null, supersededBy: null,
    }
    const svc = createItemReadService({
      getItemVersion: () => Promise.resolve(resolved),
      getLiveItemVersion: () => Promise.resolve(resolved),
      listByDocumentVersion: () => Promise.resolve([resolved]),
    })
    expect(await svc.resolveItem(userPrincipal, itemA, { versionId: itvA })).toEqual(resolved)
    expect(await svc.resolveItem(userPrincipal, itemB, { versionId: itvA })).toBeNull()
    expect(await svc.resolveItem(userPrincipal, itemA)).toEqual(resolved)

    expect(canonicalDataHash({ kind: "chart", title: "T", summary: "abc", keyFigures: ["1", "2"] }, nodeHasher)).toHaveLength(64)
    expect(canonicalDataHash({ kind: "chart", title: "T", summary: "abc" }, nodeHasher)).toHaveLength(64)
    const tie = matchItemsExact({
      previous: [
        { itemId: itemB, kind: "chart", title: "Dup", summary: "Same", pageNo: 2, ordinal: 0 },
        { itemId: itemA, kind: "chart", title: "Dup", summary: "Same", pageNo: 1, ordinal: 1 },
      ],
      incoming: [
        { kind: "chart", title: "Dup", summary: "Same", pageNo: 1, ordinal: 0 },
        { kind: "chart", title: "Dup", summary: "Same", pageNo: 2, ordinal: 0 },
      ],
      hasher: nodeHasher,
      allocateItemId: () => "itm_01ARZ3NDEKTSV4RRFFQ69G5FA9",
    })
    expect(tie.assignments.map((a) => a.itemId)).toEqual([itemA, itemB])
  })
})
