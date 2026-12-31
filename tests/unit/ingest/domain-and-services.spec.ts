import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  DEFAULT_MAX_FILES_PER_BATCH,
  DEFAULT_MIN_FREE_DISK_BYTES,
  hasPdfMagic,
  resolveWorkspaceCaps,
  type UploadCaps,
  validatePreflightCaps,
} from "../../../core/domain/ingest/caps"
import {
  computePreflightReservationBytes,
  computeRemainingReservedBytes,
  computeTotalInFlightReserved,
  computeUploadDiskNeed,
  hasEnoughDiskForReservation,
} from "../../../core/domain/ingest/disk"
import { isTerminalInboxState, nextReservationForState } from "../../../core/domain/ingest/inbox-state"
import type { Id } from "../../../core/domain/ids"
import {
  approveDocumentVersion,
  evaluateAutoApproval,
} from "../../../core/application/ingest/approval"
import {
  inboxFilePath,
  IngestError,
  loadDensityProfile,
  sweepInboxOrphans,
} from "../../../core/application/ingest/inbox"
import { runPreflightJob } from "../../../core/application/ingest/preflight"
import { runRenderStep } from "../../../core/application/ingest/render-step"
import {
  createFolderSource,
  planFolderSync,
  runSourceSyncJob,
  triggerSourceSync,
} from "../../../core/application/ingest/sources"
import {
  completeUploadSession,
  createUploadSession,
  uploadSessionContent,
} from "../../../core/application/ingest/uploads"
import { DEFAULT_INGEST_PRICING } from "../../../core/domain/ingest/estimate"
import { createFakePdfProcessor } from "../../../core/application/ports/pdf"
import { createFakeSandboxRunner } from "../../../core/application/ports/sandbox"
import { createFakeSourceFolderScanner } from "../../../core/application/ports/source-folder"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

const BASE_CAPS: UploadCaps = {
  maxUploadBytes: 100 * 1024 * 1024,
  maxPages: 1000,
  maxPagePoints: 3000,
  maxFilesPerBatch: DEFAULT_MAX_FILES_PER_BATCH,
  minFreeDiskBytes: DEFAULT_MIN_FREE_DISK_BYTES,
  renderBytesPerPage: 262_144,
  ingestAutoApproveMicros: 2_000_000,
  ingestMaxMicrosPerDocument: 20_000_000,
}

describe("ingest domain and helpers", () => {
  it("resolves workspace cap overrides and falls back on malformed settings JSON", () => {
    expect(resolveWorkspaceCaps(BASE_CAPS, null)).toEqual(BASE_CAPS)
    expect(resolveWorkspaceCaps(BASE_CAPS, "{not-json")).toEqual(BASE_CAPS)
    expect(resolveWorkspaceCaps(BASE_CAPS, JSON.stringify({ maxPages: -5 }))).toEqual(BASE_CAPS)

    const merged = resolveWorkspaceCaps(
      BASE_CAPS,
      JSON.stringify({
        maxUploadMb: 50,
        maxPages: 250,
        maxPagePoints: 2000,
        maxFilesPerBatch: 10,
        minFreeDiskBytes: 512,
        renderBytesPerPage: 1024,
        ingestAutoApproveUsd: 5,
      }),
    )
    expect(merged.maxUploadBytes).toBe(50 * 1024 * 1024)
    expect(merged.maxPages).toBe(250)
    expect(merged.maxPagePoints).toBe(2000)
    expect(merged.maxFilesPerBatch).toBe(10)
    expect(merged.minFreeDiskBytes).toBe(512)
    expect(merged.renderBytesPerPage).toBe(1024)
    expect(merged.ingestAutoApproveMicros).toBe(5_000_000)
    expect(merged.ingestMaxMicrosPerDocument).toBe(20_000_000)
  })

  it("validates PDF magic bytes and preflight cap boundaries", () => {
    expect(hasPdfMagic(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe(true)
    expect(hasPdfMagic(new Uint8Array([0x25, 0x50]))).toBe(false)
    expect(hasPdfMagic(new Uint8Array([0x48, 0x54, 0x4d, 0x4c, 0x3e]))).toBe(false)

    const okSizes = new Map([[1, { w: 612, h: 792 }]])
    expect(validatePreflightCaps({ sizeBytes: 100, pageCount: 1, encrypted: false, pageSizes: okSizes }, BASE_CAPS)).toBeNull()
    expect(validatePreflightCaps({ sizeBytes: BASE_CAPS.maxUploadBytes + 1, pageCount: 1, encrypted: false, pageSizes: okSizes }, BASE_CAPS)).toBe("too_large")
    expect(validatePreflightCaps({ sizeBytes: 100, pageCount: 1, encrypted: true, pageSizes: okSizes }, BASE_CAPS)).toBe("encrypted")
    expect(validatePreflightCaps({ sizeBytes: 100, pageCount: 0, encrypted: false, pageSizes: new Map() }, BASE_CAPS)).toBe("zero_pages")
    expect(validatePreflightCaps({ sizeBytes: 100, pageCount: 1001, encrypted: false, pageSizes: okSizes }, BASE_CAPS)).toBe("too_many_pages")
    expect(validatePreflightCaps({ sizeBytes: 100, pageCount: 1, encrypted: false, pageSizes: new Map([[1, { w: 3001, h: 792 }]]) }, BASE_CAPS)).toBe("page_too_large")
  })

  it("computes disk reservations with floor at 0 and terminal state zeroing", () => {
    expect(computeUploadDiskNeed(100, 1000)).toBe(1000)
    expect(computeUploadDiskNeed(500, 1000)).toBe(1500)
    expect(computePreflightReservationBytes(1000, 4, 250)).toBe(4000)
    expect(computeRemainingReservedBytes(100, 250)).toBe(0)
    expect(computeRemainingReservedBytes(500, 200)).toBe(300)
    expect(
      computeTotalInFlightReserved([
        { reservedBytes: 500, writtenBytes: 200 },
        { reservedBytes: 100, writtenBytes: 999 },
      ]),
    ).toBe(300)
    expect(
      hasEnoughDiskForReservation({ freeBytes: 1500, inFlightReserved: 300, needBytes: 400, minFreeBytes: 1000 }),
    ).toBe(true)
    expect(
      hasEnoughDiskForReservation({ freeBytes: 1200, inFlightReserved: 300, needBytes: 400, minFreeBytes: 1000 }),
    ).toBe(false)

    expect(isTerminalInboxState("ready")).toBe(true)
    expect(isTerminalInboxState("ingesting")).toBe(false)
    expect(nextReservationForState("ready", { reservedBytes: 100, writtenBytes: 50 })).toEqual({
      reservedBytes: 0,
      writtenBytes: 0,
    })
    expect(nextReservationForState("ingesting", { reservedBytes: 100, writtenBytes: 50 })).toEqual({
      reservedBytes: 100,
      writtenBytes: 50,
    })
  })

  it("plans folder sync moves keyed strictly by sha256 and skips ambiguous ties", () => {
    const doc1 = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA1" as Id<"doc">
    const doc2 = "doc_01ARZ3NDEKTSV4RRFFQ69G5FA2" as Id<"doc">

    const cleanMove = planFolderSync(
      [{ documentId: doc1, locator: "a/file.pdf", sha256: "aaa" }],
      [{ locator: "b/file.pdf", absPath: "/w/b/file.pdf", sizeBytes: 10, sha256: "aaa" }],
    )
    expect(cleanMove.moves).toHaveLength(1)
    expect(cleanMove.moves[0].documentId).toBe(doc1)
    expect(cleanMove.moves[0].toLocator).toBe("b/file.pdf")
    expect(cleanMove.toIngest).toHaveLength(0)

    const tie = planFolderSync(
      [
        { documentId: doc1, locator: "a/1.pdf", sha256: "bbb" },
        { documentId: doc2, locator: "a/2.pdf", sha256: "bbb" },
      ],
      [{ locator: "b/only.pdf", absPath: "/w/b/only.pdf", sizeBytes: 10, sha256: "bbb" }],
    )
    expect(tie.moves).toHaveLength(0)
    expect(tie.toIngest).toHaveLength(1)
  })

  it("sweeps inbox orphans and loads density profiles safely", async () => {
    const root = tempDir("exhibit-inbox-helper-")
    expect(await sweepInboxOrphans(root, () => Promise.resolve(new Set()))).toEqual([])
    const inboxDir = path.join(root, "inbox")
    mkdirSync(inboxDir, { recursive: true })
    writeFileSync(path.join(inboxDir, "up_live"), "ok")
    writeFileSync(path.join(inboxDir, "up_live.part"), "ok")
    writeFileSync(path.join(inboxDir, "up_orphan"), "stale")

    const removed = await sweepInboxOrphans(root, () => Promise.resolve(new Set(["up_live"])))
    expect(removed).toEqual(["up_orphan"])
    expect(existsSync(path.join(inboxDir, "up_live"))).toBe(true)
    expect(existsSync(path.join(inboxDir, "up_orphan"))).toBe(false)

    const loaded = loadDensityProfile()
    expect(loaded.placeholder).toBe(true)
    expect(loaded.p95ItemsPerPage).toBeGreaterThanOrEqual(loaded.medianItemsPerPage)
    expect(loadDensityProfile(path.join(root, "missing.json")).placeholder).toBe(true)
    const badJson = path.join(root, "bad.json")
    writeFileSync(badJson, "{bad")
    expect(loadDensityProfile(badJson).placeholder).toBe(true)
  })

  it("advances written_bytes in render-step chunks and rethrows non-ENOSPC errors", async () => {
    const root = tempDir("exhibit-render-step-")
    const deltas: number[] = []
    const pdf = createFakePdfProcessor()
    const customPdf = {
      ...pdf,
      renderPages: (_p: string, _o: string, opts?: { firstPage?: number; lastPage?: number }) =>
        Promise.resolve([
          { page: opts?.firstPage ?? 1, jpegPath: "/tmp/p1.jpg", sizeBytes: 4096 },
        ]),
    }
    const res = await runRenderStep(
      {
        dataRoot: root,
        pdf: customPdf,
        ingestStore: {
          advanceWrittenBytes: (p) => {
            deltas.push(p.deltaBytes)
            return Promise.resolve()
          },
          transitionInboxState: () => Promise.resolve(),
        },
        clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
      },
      {
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        inboxItemId: "up_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        pdfPath: "/tmp/sample.pdf",
        pageCount: 2,
        chunkSize: 1,
      },
    )
    expect(res.totalBytesWritten).toBe(8192)
    expect(deltas).toEqual([4096, 4096])

    const failPdf = {
      ...pdf,
      renderPages: () => Promise.reject(new Error("generic poppler error")),
    }
    await expect(
      runRenderStep(
        {
          dataRoot: root,
          pdf: failPdf,
          ingestStore: {
            advanceWrittenBytes: () => Promise.resolve(),
            transitionInboxState: () => Promise.resolve(),
          },
          clock: { now: () => new Date("2026-12-24T12:00:00.000Z") },
        },
        {
          workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FA2",
          inboxItemId: "up_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          pdfPath: "/tmp/sample.pdf",
          pageCount: 1,
        },
      ),
    ).rejects.toThrow("generic poppler error")

    // Fake port helpers sanity & edge cases
    const fakeSbx = createFakeSandboxRunner({ level: "full" })
    expect(await fakeSbx.probe()).toBe("full")
    await expect(fakeSbx.exec("nonexistent-cmd", [])).rejects.toMatchObject({ code: "sandbox_binary_missing" })
    const customSbx = createFakeSandboxRunner({
      level: "limited",
      handler: () => Promise.resolve({ stdout: new Uint8Array([65, 66]), stderr: "err", exitCode: 0 }),
    })
    expect((await customSbx.exec("x", [])).stdout).toBe("AB")
    expect(Array.from((await customSbx.execBuffer("x", [])).stdout)).toEqual([65, 66])

    const fakeScanner = createFakeSourceFolderScanner(() => [
      { locator: "a.pdf", sha256: "a".repeat(64), bytes: new Uint8Array([1, 2, 3]) },
    ])
    expect(await fakeScanner.scan("/root")).toHaveLength(1)
    expect((await fakeScanner.hashFile("/root/a.pdf")).sizeBytes).toBe(3)
    expect((await fakeScanner.copyToInbox("/root/a.pdf", "/tmp/x", 10)).sizeBytes).toBe(3)
    await expect(fakeScanner.hashFile("/root/missing.pdf")).rejects.toThrow("Fake file not found")
    await expect(fakeScanner.copyToInbox("/root/a.pdf", "/tmp/x", 2)).rejects.toThrow("maxBytes")

    await expect(pdf.preflight(path.join(root, "nope.pdf"))).rejects.toMatchObject({ code: "unreadable" })
    const truncPath = path.join(root, "trunc.pdf")
    writeFileSync(truncPath, "%PDF-1.4\nno eof")
    await expect(pdf.preflight(truncPath)).rejects.toMatchObject({ code: "unreadable" })
    expect(await pdf.extractText(truncPath)).toEqual([])
    expect(await pdf.renderPageGrayPixels(truncPath, 1)).toBeNull()
  })

  it("handles error branches in approval, preflight, uploads, and source sync services", async () => {
    const root = tempDir("exhibit-svc-err-")
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const wsId = "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"ws">
    const usrId = "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"usr">
    const docId = "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"doc">
    const dvId = "dv_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"dv">
    const upId = "up_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"up">
    const srcId = "src_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"src">
    const userPrincipal = { kind: "user" as const, userId: usrId, workspaceId: wsId, role: "owner" as const, via: "local" as const }
    const sharePrincipal = { kind: "share" as const, linkId: "shr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as Id<"shr">, workspaceId: wsId }

    expect(
      evaluateAutoApproval({ costMicrosHigh: 25_000_000, autoApproveMicros: 2_000_000, maxMicrosPerDocument: 20_000_000 }).status,
    ).toBe("exceeds_ceiling")
    await expect(
      approveDocumentVersion(
        {
          store: { getTarget: () => Promise.resolve(null), approveInTx: () => Promise.reject(new Error("unused")) },
          clock,
          maxMicrosPerDocument: 20_000_000,
        },
        { scope: { workspaceId: wsId, actor: { kind: "user", userId: usrId }, requestId: "r1" }, userId: usrId, documentId: docId, versionId: dvId },
      ),
    ).rejects.toMatchObject({ status: 404, code: "not_found" })

    const stubStoreBase = {
      getWorkspaceSettingsJson: () => Promise.resolve(null),
      getInboxItem: () => Promise.resolve(null),
      getSource: () => Promise.resolve(null),
      rejectInboxItemInTx: () => Promise.resolve(),
    }
    const stubStore = stubStoreBase as never

    const uploadDeps = {
      dataRoot: root,
      defaultCaps: BASE_CAPS,
      densities: loadDensityProfile(),
      getPrices: () => DEFAULT_INGEST_PRICING,
      store: stubStore,
      disk: { freeBytes: () => Promise.resolve(10 * 1024 * 1024 * 1024), readMountTable: () => Promise.resolve(null) },
      pdf: createFakePdfProcessor(),
      clock,
    }

    await expect(
      createUploadSession(uploadDeps, { principal: sharePrincipal, input: { filename: "a.pdf", bytes: 100, sha256: "a".repeat(64) }, requestId: "r" }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      createUploadSession(uploadDeps, { principal: userPrincipal, input: { filename: "a.pdf", bytes: BASE_CAPS.maxUploadBytes + 1, sha256: "a".repeat(64) }, requestId: "r" }),
    ).rejects.toMatchObject({ status: 413 })
    for (const badName of ["../escape.pdf", "..\\escape.pdf", "sub/dir.pdf", "/etc/passwd", `a${String.fromCharCode(0)}b.pdf`, ".."]) {
      await expect(
        createUploadSession(uploadDeps, { principal: userPrincipal, input: { filename: badName, bytes: 100, sha256: "a".repeat(64) }, requestId: "r" }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_parameter" })
    }
    for (const badLoc of ["../escape.pdf", "a/../../escape.pdf", "/abs/path.pdf", "a\\b.pdf", "C:drive.pdf", "a\nb.pdf"]) {
      await expect(
        createUploadSession(uploadDeps, { principal: userPrincipal, input: { filename: "ok.pdf", locator: badLoc, bytes: 100, sha256: "a".repeat(64) }, requestId: "r" }),
      ).rejects.toMatchObject({ status: 400, code: "invalid_parameter" })
    }
    expect(() => inboxFilePath(root, "../escape")).toThrow()
    await expect(uploadSessionContent(uploadDeps, { principal: userPrincipal, inboxItemId: upId, stream: null, requestId: "r" })).rejects.toMatchObject({ status: 404 })
    await expect(completeUploadSession(uploadDeps, { principal: userPrincipal, inboxItemId: upId, requestId: "r" })).rejects.toMatchObject({ status: 404 })

    const nonReceivingDeps = {
      ...uploadDeps,
      store: {
        ...stubStoreBase,
        getInboxItem: () => Promise.resolve({ id: upId, state: "hashing", sha256: null, sizeBytes: null }),
      } as never,
    }
    await expect(uploadSessionContent(nonReceivingDeps, { principal: userPrincipal, inboxItemId: upId, stream: null, requestId: "r" })).rejects.toMatchObject({ status: 409 })
    await expect(completeUploadSession(nonReceivingDeps, { principal: userPrincipal, inboxItemId: upId, requestId: "r" })).rejects.toMatchObject({ status: 409 })

    const receivingDeps = {
      ...uploadDeps,
      store: {
        ...stubStoreBase,
        getInboxItem: () => Promise.resolve({ id: upId, state: "receiving" }),
      } as never,
    }
    await expect(uploadSessionContent(receivingDeps, { principal: userPrincipal, inboxItemId: upId, stream: null, requestId: "r" })).rejects.toMatchObject({ status: 415 })
    const shortStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0x25, 0x50]))
        c.close()
      },
    })
    await expect(uploadSessionContent(receivingDeps, { principal: userPrincipal, inboxItemId: upId, stream: shortStream, requestId: "r" })).rejects.toMatchObject({ status: 415 })

    await expect(
      runPreflightJob(
        {
          dataRoot: root,
          defaultCaps: BASE_CAPS,
          store: stubStore,
          blobs: {} as never,
          clock,
          withBlobsLease: (_o, fn) => fn({ name: "blobs", ownerId: "o", epoch: 1, expiresAt: "2026-12-25T00:00:00.000Z" }),
        },
        { scope: { workspaceId: wsId, actor: { kind: "system", component: "w" }, requestId: "r" }, leaseOwner: "o" },
        { inboxItemId: upId, pageCount: 1, sandboxLevel: "limited", estimate: { pages: 1, calls: 1, costMicrosLow: 10, costMicrosHigh: 20, lowUsd: 0, highUsd: 0, densityVersion: "v", placeholder: true } },
      ),
    ).rejects.toMatchObject({ code: "inbox_item_not_found" })

    await expect(
      runPreflightJob(
        {
          dataRoot: root,
          defaultCaps: BASE_CAPS,
          store: {
            ...stubStoreBase,
            getInboxItem: () => Promise.resolve({ id: upId, sha256: null, sizeBytes: null }),
          } as never,
          blobs: {} as never,
          clock,
          withBlobsLease: (_o, fn) => fn({ name: "blobs", ownerId: "o", epoch: 1, expiresAt: "2026-12-25T00:00:00.000Z" }),
        },
        { scope: { workspaceId: wsId, actor: { kind: "system", component: "w" }, requestId: "r" }, leaseOwner: "o" },
        { inboxItemId: upId, pageCount: 1, sandboxLevel: "limited", estimate: { pages: 1, calls: 1, costMicrosLow: 10, costMicrosHigh: 20, lowUsd: 0, highUsd: 0, densityVersion: "v", placeholder: true } },
      ),
    ).rejects.toMatchObject({ code: "inbox_file_missing" })

    await expect(createFolderSource({ store: stubStore, clock }, { principal: sharePrincipal, name: "x", rootPath: root, requestId: "r" })).rejects.toBeInstanceOf(IngestError)
    await expect(triggerSourceSync({ store: stubStore, clock }, { principal: userPrincipal, sourceId: srcId, requestId: "r" })).rejects.toMatchObject({ status: 404 })
    await expect(
      runSourceSyncJob(
        { ...uploadDeps, scanner: createFakeSourceFolderScanner(() => []) },
        { workspaceId: wsId, actor: { kind: "system", component: "w" }, requestId: "r" },
        { sourceId: srcId },
      ),
    ).rejects.toMatchObject({ code: "source_not_found" })
  })
})
