import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import sharp from "sharp"
import { afterEach, describe, expect, it } from "vitest"

import { createFsBlobStore } from "../../../core/adapters/blob-fs"
import { createSqliteCatalogFiles } from "../../../core/adapters/catalog-sqlite/files"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { createSqliteLeaseStore } from "../../../core/adapters/queue-sqlite"
import { createAssetsService, parseByteRangeHeader, sanitizeDispositionFilename, snapAssetWidth } from "../../../core/application/assets"
import { BackupBlobMissingError, runBackupLeaseCore } from "../../../core/application/backup/run"
import { scanCanaryResidue } from "../../../core/application/deletion/canary-scan"
import {
  BLOB_KIND_INVENTORY,
  deriveFkDeleteOrder,
  REQUIRED_BLOB_KINDS,
  TABLE_INVENTORY,
  validatePurgeInventorySchema,
} from "../../../core/application/deletion/inventory"
import { acquireMaintenanceFlagInDb } from "../../../core/application/deletion/maintenance"
import { executePurgeCatalogTx } from "../../../core/application/deletion/purge-catalog-tx"
import { parseTombstonesFile, replayTombstonesOnCatalog } from "../../../core/application/deletion/replay"
import { restoreDocument } from "../../../core/application/deletion/restore"
import { trashDocument } from "../../../core/application/deletion/trash"
import { createItemSourceService } from "../../../core/application/items/source"
import type { Principal } from "../../../core/application/local/principal"
import { createSseHub } from "../../../core/application/local/sse-hub"
import { LeaseHeldError } from "../../../core/application/ports/lease"
import { BudgetExhaustedError, secondsUntilIso } from "../../../core/application/usage/caps"
import { createMemoryUsageStore, createUsageMeter } from "../../../core/application/usage/meter"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected value")
  return v
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

describe("w11/application-edge-cases", () => {
  it("assets helpers handle width snapping, filename sanitization, and byte range edge cases", () => {
    expect(snapAssetWidth(100, [])).toBe(100)
    expect(snapAssetWidth(0, [])).toBe(1)
    expect(snapAssetWidth(200, [320, 640, 1280])).toBe(320)
    expect(snapAssetWidth(640, [320, 640, 1280])).toBe(640)
    expect(snapAssetWidth(5000, [320, 640, 1280])).toBe(1280)

    expect(sanitizeDispositionFilename(null, "fallback")).toBe("fallback")
    expect(sanitizeDispositionFilename("\r\n\0\u0007\"\\/", "fb")).toBe("fb")
    expect(sanitizeDispositionFilename('report\r\n"Q4"\\final.pdf')).toBe("report Q4 final.pdf")

    expect(parseByteRangeHeader(null, 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=0-10", 0)).toBeNull()
    expect(parseByteRangeHeader("items=0-10", 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=-", 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRangeHeader("bytes=-0", 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=20-", 100)).toEqual({ start: 20, end: 99 })
    expect(parseByteRangeHeader("bytes=100-", 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=50-10", 100)).toBeNull()
    expect(parseByteRangeHeader("bytes=10-200", 100)).toEqual({ start: 10, end: 99 })
  })

  it("sseHub tracks per-principal limits, double unregister, and shutdownAll", () => {
    const hub = createSseHub({ maxPerPrincipal: 2 })
    let shutdowns = 0
    const mkHandle = () => ({ sendShutdown: () => { shutdowns += 1 } })

    const u1 = hub.tryRegister(mkHandle(), "ws1:u1")
    const u2 = hub.tryRegister(mkHandle(), "ws1:u1")
    const u3 = hub.tryRegister(mkHandle(), "ws1:u1")
    expect(u1).not.toBeNull()
    expect(u2).not.toBeNull()
    expect(u3).toBeNull()
    expect(hub.activeCount("ws1:u1")).toBe(2)
    expect(hub.activeCount("ws1:other")).toBe(0)
    expect(hub.activeCount()).toBe(2)

    u1?.()
    u1?.() // double unregister is a safe no-op
    expect(hub.activeCount("ws1:u1")).toBe(1)

    const uPlain = hub.register(mkHandle())
    const uKeyed = hub.register(mkHandle(), "ws1:u2")
    expect(hub.activeCount()).toBe(3)
    expect(hub.activeCount("ws1:u2")).toBe(1)

    hub.shutdownAll()
    expect(shutdowns).toBe(3)
    expect(hub.activeCount()).toBe(0)
    uPlain()
    uKeyed()
  })

  it("inventory validator catches missing/extra tables, missing blob kinds, bad refs, and derives FK order with cycles", () => {
    const sql = `
create table blob (
  workspace_id text not null,
  sha256 text not null,
  primary key (workspace_id, sha256)
);
create table alpha (
  workspace_id text not null,
  id text not null,
  bad_sha256 text,
  primary key (workspace_id, id)
);
create table beta (
  workspace_id text not null,
  id text not null,
  alpha_id text,
  primary key (workspace_id, id),
  foreign key (workspace_id, alpha_id) references alpha (workspace_id, id)
);
`
    const res = validatePurgeInventorySchema({
      sql,
      tableInventory: { blob: "delete", alpha: "delete", ghost_table: "none" },
      blobKindInventory: { pdf: "delete" },
      blobRefColumns: [
        { table: "missing_tbl", column: "sha256" },
        { table: "alpha", column: "bad_sha256" },
      ],
      exemptHashColumns: [],
    })
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.includes('"beta"'))).toBe(true)
    expect(res.errors.some((e) => e.includes('Blob kind "crop"'))).toBe(true)
    expect(res.errors.some((e) => e.includes("missing_tbl.sha256"))).toBe(true)
    expect(res.errors.some((e) => e.includes("lacks composite FK"))).toBe(true)

    const order = deriveFkDeleteOrder(sql, ["alpha", "beta"])
    expect(order.indexOf("beta")).toBeLessThan(order.indexOf("alpha"))
    expect(TABLE_INVENTORY.document).toBe("delete")
    expect(BLOB_KIND_INVENTORY.pdf).toBe("delete")
    expect(REQUIRED_BLOB_KINDS.length).toBeGreaterThan(0)
  })

  it("parseTombstonesFile handles missing, empty, duplicate, and corrupt lines", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-edge-tmb-"))
    dirs.push(dir)
    const missing = path.join(dir, "nope.jsonl")
    expect(parseTombstonesFile(missing)).toEqual({ lines: [], truncatedPartialLine: false, hadDuplicates: false })

    const empty = path.join(dir, "empty.jsonl")
    writeFileSync(empty, "")
    expect(parseTombstonesFile(empty)).toEqual({ lines: [], truncatedPartialLine: false, hadDuplicates: false })

    const mixed = path.join(dir, "mixed.jsonl")
    const valid = JSON.stringify({
      id: "tmb_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      entityType: "document",
      entityId: "doc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      locator: "a.pdf",
      sha256: null,
      deletedAt: "2026-12-24T12:00:00.000Z",
      deletedBy: null,
    })
    writeFileSync(mixed, `${valid}\n${valid}\n{"incomplete":true}\n{truncated`)
    const parsed = parseTombstonesFile(mixed)
    expect(parsed.lines).toHaveLength(1)
    expect(parsed.hadDuplicates).toBe(true)
    expect(parsed.truncatedPartialLine).toBe(true)
  })

  it("assets service, backup lease core, item source, trash and restore cover error and branch paths", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-edge-app-"))
    const backupDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-edge-bak-"))
    dirs.push(dir, backupDir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createNodeIdGen(clock)
    const prepared = await prepareDataRoot(dir, { clock })
    const store = createSqliteCatalogStore({ dbPath: path.join(dir, "catalog.db"), clock, idGen, role: "worker" })
    const leases = createSqliteLeaseStore({ writer: store.writer, clock })
    const blobs = createFsBlobStore({ dataRoot: dir, writer: store.writer, clock, role: "worker" })
    const catalogFiles = createSqliteCatalogFiles()
    const searchIndex = { ensure: () => Promise.resolve(), deleteDocs: () => Promise.resolve() } as never

    try {
      const wsId = prepared.defaultWorkspaceId
      const usrId = prepared.localUserId
      const principal: Principal = { kind: "user", userId: usrId, workspaceId: wsId, role: "owner", via: "local" }
      const apiKeyPrincipal: Principal = {
        kind: "apiKey",
        keyId: idGen.next("key"),
        userId: usrId,
        workspaceId: wsId,
        role: "owner",
        scopes: new Set(["read", "write"]),
      }
      const scope = { workspaceId: wsId, actor: { kind: "user" as const, userId: usrId }, requestId: "e1" }
      const now = clock.now().toISOString()

      const img = new Uint8Array(
        await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 20, g: 40, b: 80 } } })
          .png()
          .toBuffer(),
      )
      const imgSha = createHash("sha256").update(img).digest("hex")
      const pdfBytes = new TextEncoder().encode("%PDF-1.4\nedge-pdf\n%%EOF")
      const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")

      const lease = await leases.acquire("blobs", "seed:e1", 60_000)
      await blobs.put(scope, must(lease), img, { mime: "image/png", maxBytes: 10 * 1024 * 1024 })
      await blobs.put(scope, must(lease), pdfBytes, { mime: "application/pdf", maxBytes: 1024 * 1024 })
      await leases.release("blobs", "seed:e1", must(lease).epoch)

      const srcId = idGen.next("src")
      const docId = idGen.next("doc")
      const dvId = idGen.next("dv")
      const itemId = idGen.next("itm")
      const itvId = idGen.next("itv")
      const pageAssetId = idGen.next("ast")

      await store.writer.write((db) => {
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)").run(wsId, srcId, now)
        db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'e.pdf', 'Edge Doc', ?)").run(wsId, docId, srcId, now)
        db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, page_count, state, created_at, published_at) values (?, ?, ?, 1, ?, ?, 1, 'published', ?, ?)").run(wsId, dvId, docId, pdfSha, pdfBytes.byteLength, now, now)
        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(dvId, wsId, docId)
        db.prepare("insert into page (workspace_id, document_version_id, page_no, width_pt, height_pt, image_sha256, status) values (?, ?, 1, 612, 792, ?, 'ok')").run(wsId, dvId, imgSha)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 800, 400, 120, ?)").run(wsId, pageAssetId, dvId, imgSha, now)
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, itemId, docId, now)
        db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, bbox_x, bbox_y, bbox_w, bbox_h, crop_sha256, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'Edge Chart', 1, 'sum', 0.1, 0.2, 0.5, 0.4, ?, 'edge', 'vlm', 'live', ?)").run(wsId, itvId, itemId, dvId, imgSha, now)
      })

      // ItemSource with explicit versionId, bbox, pageAssetId, and missing item
      const itemSource = createItemSourceService(store.writer)
      const resolvedSrc = await itemSource.getItemSource(principal, itemId, { versionId: itvId })
      expect(resolvedSrc?.pageAssetId).toBe(pageAssetId)
      expect(resolvedSrc?.bbox).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 })
      expect(await itemSource.getItemSource(principal, idGen.next("itm"))).toBeNull()

      // Assets service: buildVariantsForVersion + hit built variant + download=true + PDF 416 range
      const assets = createAssetsService({
        writer: store.writer,
        blobs,
        leases,
        clock,
        idGen,
        assetWidths: [320, 640],
        leaseTtlMs: 60_000,
      })
      const built = await assets.buildAssetVariants(scope, dvId, "var:1")
      expect(built.variantsWritten).toBe(2)

      const cropHit = await assets.getItemCrop(principal, itemId, { width: 320, download: true })
      expect(cropHit?.status).toBe(200)
      expect(cropHit?.headers["Content-Disposition"]).toContain("attachment")

      const pdfBadRange = await assets.getVersionPdf(principal, docId, dvId, { rangeHeader: "bytes=9999-10000" })
      expect(pdfBadRange?.status).toBe(200)
      const pdf206 = await assets.getVersionPdf(principal, docId, dvId, { rangeHeader: "bytes=0-3" })
      expect(pdf206?.status).toBe(206)
      expect(await assets.getAsset(principal, idGen.next("ast"), {})).toBeNull()
      expect(await assets.getItemCrop(principal, idGen.next("itm"), {})).toBeNull()

      // Backup lease core edge cases: target inside dataRoot throws, second run skips existing blobs, fallback without listReferencedBlobs, missing blob throws
      await expect(
        runBackupLeaseCore(
          { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 1_000 },
          { targetDir: path.join(dir, "inside-backup"), ownerId: "b:bad" },
        ),
      ).rejects.toThrow("outside CS_DATA_ROOT")

      const b1 = await runBackupLeaseCore(
        {
          dataRoot: dir,
          writer: store.writer,
          catalogFiles: { ...catalogFiles, listReferencedBlobs: undefined },
          leases,
          clock,
          leaseTtlMs: 60_000,
          maxWaitMs: 1_000,
        },
        { targetDir: backupDir, ownerId: "b:1" },
      )
      expect(b1.copiedBlobs).toBeGreaterThanOrEqual(2)
      const b2 = await runBackupLeaseCore(
        { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 1_000 },
        { targetDir: backupDir, ownerId: "b:2" },
      )
      expect(b2.skippedExistingBlobs).toBeGreaterThanOrEqual(2)

      // Held blobs lease causes LeaseHeldError when maxWaitMs=0
      const blocker = await leases.acquire("blobs", "blocker:1", 60_000)
      await expect(
        runBackupLeaseCore(
          { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 0 },
          { targetDir: backupDir, ownerId: "b:3" },
        ),
      ).rejects.toThrow(LeaseHeldError)
      await leases.release("blobs", "blocker:1", must(blocker).epoch)

      // Missing blob file on disk throws BackupBlobMissingError
      const missingSha = "f".repeat(64)
      await store.writer.write((db) => {
        db.prepare("insert into blob (workspace_id, sha256, size_bytes, mime, storage_key, created_at) values (?, ?, 10, 'image/png', 'blobs/missing/ff/missing', ?)").run(wsId, missingSha, now)
        db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, created_at) values (?, ?, ?, 'crop', ?, 'image/png', ?)").run(wsId, idGen.next("ast"), dvId, missingSha, now)
      })
      await expect(
        runBackupLeaseCore(
          { dataRoot: dir, writer: store.writer, catalogFiles, leases, clock, leaseTtlMs: 60_000, maxWaitMs: 1_000 },
          { targetDir: backupDir, ownerId: "b:missing" },
        ),
      ).rejects.toThrow(BackupBlobMissingError)

      // Restore edge cases: not_found, not_trashed, window_expired
      expect((await restoreDocument({ writer: store.writer, clock, idGen, trashDays: 30, vectorStoreEnabled: false }, { principal, documentId: idGen.next("doc"), requestId: "r0" })).status).toBe("not_found")
      expect((await restoreDocument({ writer: store.writer, clock, idGen, trashDays: 30, vectorStoreEnabled: false }, { principal, documentId: docId, requestId: "r1" })).status).toBe("not_trashed")

      // Trash with apiKeyPrincipal and purgeNow=true, then restore after trash window expired
      const trashed = await trashDocument(
        { writer: store.writer, leases, searchIndex, clock, idGen, leaseTtlMs: 60_000, trashDays: 30 },
        { principal: apiKeyPrincipal, documentId: docId, requestId: "tr1", purgeNow: true },
      )
      expect(trashed?.purgeJobId).toMatch(/^job_/)

      const futureClock = { now: () => new Date("2027-03-01T12:00:00.000Z") }
      expect((await restoreDocument({ writer: store.writer, clock: futureClock, idGen, trashDays: 30, vectorStoreEnabled: false }, { principal, documentId: docId, requestId: "r2" })).status).toBe("window_expired")

      // Replay tombstones on a fresh catalog is safe when tombstones file is empty/missing
      const replayRes = await replayTombstonesOnCatalog({
        tombstonesFilePath: path.join(dir, "no-tombstones.jsonl"),
        writer: store.writer,
        clock,
        idGen,
      })
      expect(replayRes.purgedDocuments).toBe(0)

      // Documents service display states & updateDocument edge cases via compose()
      const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, { clock, idGen, catalog: store })
      try {
        expect((await must(container.services.documents).updateDocument(principal, docId, { title: "X" }, { ifMatch: null, requestId: "u1" })).status).toBe("precondition_required")
        expect((await must(container.services.documents).updateDocument(principal, idGen.next("doc"), { title: "X" }, { ifMatch: "*", requestId: "u2" })).status).toBe("not_found")
        const trashList = await must(container.services.documents).listLibrary(principal, { trash: true })
        expect(trashList.data.length).toBe(1)
        const liveList = await must(container.services.documents).listLibrary(principal, { trash: false })
        expect(liveList.data.length).toBe(0)

        // Usage report with from/to + hasAnyLimits(wsId) + replaceLimits with apiKey & system principals
        const rep = await must(container.services.usage).getReport(principal, {
          from: "2026-01-01T00:00:00.000Z",
          to: "2027-01-01T00:00:00.000Z",
        })
        expect(rep.totalCalls).toBe(0)
        expect(must(container.services.usage).hasAnyLimits(wsId)).toBe(false)
        const sysPrincipal: Principal = { kind: "system", job: idGen.next("job"), actAs: principal }
        const putApi = await must(container.services.usage).replaceLimits(
          apiKeyPrincipal,
          [{ scope: "workspace", scopeId: wsId, period: "day", limitMicros: 10_000, mode: "warn" }],
          { ifMatch: "*", requestId: "ul-api" },
        )
        expect(putApi.status).toBe("updated")
        expect(must(container.services.usage).hasAnyLimits(wsId)).toBe(true)
        const putSys = await must(container.services.usage).replaceLimits(
          sysPrincipal,
          [],
          { ifMatch: "*", requestId: "ul-sys" },
        )
        expect(putSys.status).toBe("updated")

        // BudgetExhaustedError & secondsUntilIso edge cases
        const jobBudgetErr = new BudgetExhaustedError({ ok: false, reason: "job_budget", remainingMicros: 0 })
        expect(jobBudgetErr.message).toContain("Job budget")
        expect(secondsUntilIso(Date.now(), "not-a-date")).toBe(60)

        // Maintenance flag already held by another owner returns acquired: false
        const m1 = await store.writer.write((db) =>
          acquireMaintenanceFlagInDb({ db, ownerId: "m:1", nowMs: clock.now().getTime(), maxSeconds: 60 }),
        )
        expect(m1.acquired).toBe(true)
        const m2 = await store.writer.write((db) =>
          acquireMaintenanceFlagInDb({ db, ownerId: "m:2", nowMs: clock.now().getTime(), maxSeconds: 60 }),
        )
        expect(m2.acquired).toBe(false)

        // executePurgeCatalogTx on missing doc returns null
        const missingPurge = await store.writer.unitOfWork((db) =>
          executePurgeCatalogTx({
            db,
            workspaceId: wsId,
            documentId: idGen.next("doc"),
            tombstoneId: idGen.next("tmb"),
            nowIso: now,
            deletedBy: usrId,
          }),
        )
        expect(missingPurge).toBeNull()

        // buildAssetVariants on version with no crops + tiny crop, getVersionPdf missing
        const emptyDv = idGen.next("dv")
        expect((await assets.buildAssetVariants(scope, emptyDv, "var:empty")).variantsWritten).toBe(0)
        expect(await assets.getVersionPdf(principal, docId, emptyDv, {})).toBeNull()

        // Document displayState variants + updateDocument with all fields & pagination
        const docStates = ["awaiting_start", "extracting", "failed", "rejected", "staged"] as const
        const createdDocs: string[] = []
        const pubId = idGen.next("pub")
        const pserId = idGen.next("pser")
        const ednId = idGen.next("edn")
        await store.writer.write((db) => {
          db.prepare("insert into publisher (workspace_id, id, name, slug) values (?, ?, 'Pub', 'pub')").run(wsId, pubId)
          db.prepare("insert into publication_series (workspace_id, id, publisher_id, name, slug) values (?, ?, ?, 'Ser', 'ser')").run(wsId, pserId, pubId)
          db.prepare("insert into edition (workspace_id, id, series_id, label, period_date) values (?, ?, ?, '2026', '2026-01-01')").run(wsId, ednId, pserId)
          for (let i = 0; i < docStates.length; i += 1) {
            const dId = idGen.next("doc")
            const vId = idGen.next("dv")
            createdDocs.push(dId)
            db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, ?, ?, ?)").run(wsId, dId, srcId, `s${String(i)}.pdf`, `S${String(i)}`, now)
            db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, 10, ?, ?)").run(
              wsId,
              vId,
              dId,
              pdfSha,
              docStates[i] === "awaiting_start" ? "queued" : docStates[i],
              now,
            )
            if (docStates[i] === "awaiting_start") {
              db.prepare("insert into inbox_item (workspace_id, id, source_id, locator, filename, state, document_id, document_version_id, estimate_json, created_at, updated_at) values (?, ?, ?, ?, ?, 'needs_approval', ?, ?, ?, ?, ?)").run(
                wsId,
                idGen.next("up"),
                srcId,
                `s${String(i)}.pdf`,
                `s${String(i)}.pdf`,
                dId,
                vId,
                JSON.stringify({ lowUsd: 0.01, highUsd: 0.05 }),
                now,
                now,
              )
            }
          }
        })
        const page1 = await must(container.services.documents).listDocuments(principal, { limit: 2 })
        expect(page1.data).toHaveLength(2)
        expect(page1.page.hasMore).toBe(true)
        const page2 = await must(container.services.documents).listDocuments(principal, {
          limit: 10,
          cursor: page1.page.nextCursor ?? undefined,
        })
        expect(page2.data.length).toBeGreaterThanOrEqual(1)

        const firstDocId = createdDocs[0] as `doc_${string}`
        const stalePatch = await must(container.services.documents).updateDocument(
          principal,
          firstDocId,
          { title: "New" },
          { ifMatch: '"wrong"', requestId: "u-stale" },
        )
        expect(stalePatch.status).toBe("precondition_failed")
        const fullPatch = await must(container.services.documents).updateDocument(
          principal,
          firstDocId,
          { title: "Patched", locator: "patched.pdf", publisherId: pubId, seriesId: pserId, editionId: ednId },
          { ifMatch: "*", requestId: "u-full" },
        )
        expect(fullPatch.status).toBe("updated")

        // replayTombstonesOnCatalog skips non-document and already-absent documents
        const tmbPath = path.join(dir, "replay-edge.jsonl")
        writeFileSync(
          tmbPath,
          [
            JSON.stringify({ id: idGen.next("tmb"), workspaceId: wsId, entityType: "other", entityId: "x", locator: null, sha256: null, deletedAt: now, deletedBy: null }),
            JSON.stringify({ id: idGen.next("tmb"), workspaceId: wsId, entityType: "document", entityId: idGen.next("doc"), locator: null, sha256: null, deletedAt: now, deletedBy: null }),
          ].join("\n") + "\n",
        )
        const replaySkip = await replayTombstonesOnCatalog({ tombstonesFilePath: tmbPath, writer: store.writer, clock, idGen })
        expect(replaySkip.purgedDocuments).toBe(0)

        // Memory usage store branch coverage (job budget deny, settle, release, reap, list)
        const memStore = createMemoryUsageStore()
        const memMeter = createUsageMeter({ store: memStore, clock, idGen, reservationTtlMs: 1_000 })
        const budgetJobId = idGen.next("job")
        memStore.setJobBudget(wsId, budgetJobId, 500)
        const r1 = await memMeter.reserve(principal, budgetJobId, "extract.page.detect", 300)
        expect(r1.ok).toBe(true)
        const r2 = await memMeter.reserve(principal, budgetJobId, "extract.page.detect", 300)
        expect(r2.ok).toBe(false)
        if (r1.ok) {
          await memMeter.release(r1.reservation)
          await memMeter.release(r1.reservation)
        }
        const r3 = await memMeter.reserve(principal, budgetJobId, "extract.page.detect", 400)
        expect(r3.ok).toBe(true)
        if (r3.ok) {
          await memMeter.settle(r3.reservation, {
            id: idGen.next("ldg"),
            workspaceId: wsId,
            userId: usrId,
            apiKeyId: null,
            jobId: budgetJobId,
            askId: null,
            requestId: "mem-1",
            task: "extract.page.detect",
            source: "job",
            ruleTableVersion: "v1",
            ruleId: "r1",
            modelRequested: "m",
            modelActual: "m",
            providerActual: "p",
            fallbackReason: null,
            inputTokens: 10,
            outputTokens: 5,
            images: null,
            audioMs: null,
            latencyMs: 5,
            cacheHit: false,
            cacheKey: null,
            promptSha: null,
            schemaSha: null,
            costMicros: 200,
            costSource: "provider",
            status: "ok",
            createdAt: now,
          })
        }
        expect(memStore.getJobBudgetState(wsId, budgetJobId).spentMicros).toBe(200)
        expect(memStore.listLedger(wsId)).toHaveLength(1)
        expect(memStore.listReservations(wsId)).toHaveLength(2)
        expect(await memStore.reapExpiredInTx("2028-01-01T00:00:00.000Z")).toBe(0)

        // Canary scan with empty needles and missing dataRoot
        expect(scanCanaryResidue({ dataRoot: path.join(dir, "does-not-exist"), needles: ["x"] }).hits).toEqual([])
        expect(scanCanaryResidue({ dataRoot: dir, needles: [] }).hits).toEqual([])

        // Additional branch coverage for documents, assets range, and chart_family cleanup
        expect(await must(container.services.documents).getDocument(principal, idGen.next("doc"))).toBeNull()
        expect(await must(container.services.documents).listVersions(principal, idGen.next("doc"))).toBeNull()
        const tinyCrop = new Uint8Array(
          await sharp({ create: { width: 10, height: 10, channels: 3, background: { r: 1, g: 2, b: 3 } } })
            .png()
            .toBuffer(),
        )
        const tinySha = createHash("sha256").update(tinyCrop).digest("hex")
        const lTiny = await leases.acquire("blobs", "seed:tiny", 60_000)
        await blobs.put(scope, must(lTiny), tinyCrop, { mime: "image/png", maxBytes: 1024 * 1024 })
        await leases.release("blobs", "seed:tiny", must(lTiny).epoch)
        const tinyDoc = idGen.next("doc")
        const tinyDv = idGen.next("dv")
        const tinyItm = idGen.next("itm")
        const tinyItv = idGen.next("itv")
        const tinyAssetId = idGen.next("ast")
        const tinyPdfAssetId = idGen.next("ast")
        const colId = idGen.next("col")
        const famId = idGen.next("fam")
        await store.writer.write((db) => {
          db.prepare("insert into document (workspace_id, id, source_id, locator, title, created_at) values (?, ?, ?, 'tiny.pdf', 'Tiny', ?)").run(wsId, tinyDoc, srcId, now)
          db.prepare("insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, size_bytes, state, created_at) values (?, ?, ?, 1, ?, 10, 'published', ?)").run(wsId, tinyDv, tinyDoc, pdfSha, now)
          db.prepare("insert into page (workspace_id, document_version_id, page_no, status) values (?, ?, 1, 'ok')").run(wsId, tinyDv)
          db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)").run(wsId, tinyItm, tinyDoc, now)
          db.prepare("insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, status, created_at) values (?, ?, ?, ?, 1, 1, 'chart', 'Tiny', 1, 's', ?, 'tiny', 'vlm', 'live', ?)").run(wsId, tinyItv, tinyItm, tinyDv, tinySha, now)
          db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'image/png', 1, 10, 10, 72, ?)").run(wsId, tinyAssetId, tinyDv, tinySha, now)
          db.prepare("insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, width, height, dpi, created_at) values (?, ?, ?, 'page', ?, 'application/pdf', null, null, null, null, ?)").run(wsId, tinyPdfAssetId, tinyDv, pdfSha, now)
          db.prepare("insert into collection (workspace_id, id, name, owner_id, created_at, updated_at) values (?, ?, 'C', ?, ?, ?)").run(wsId, colId, usrId, now, now)
          db.prepare("insert into chart_family (workspace_id, id, title, kind, created_by, created_at) values (?, ?, 'AutoFam', 'chart', 'auto', ?)").run(wsId, famId, now)
          db.prepare("insert into chart_family_member (workspace_id, family_id, item_id, score, method, status) values (?, ?, ?, 0.9, 'exact', 'auto')").run(wsId, famId, tinyItm)
          db.prepare("insert into collection_member (workspace_id, collection_id, id, member_type, family_id, position, added_by, added_at) values (?, ?, ?, 'family', ?, 1, ?, ?)").run(wsId, colId, idGen.next("cmb"), famId, usrId, now)
        })
        const rangedPdfAsset = await assets.getAsset(principal, tinyPdfAssetId, { rangeHeader: "bytes=0-7" })
        expect(rangedPdfAsset?.status).toBe(206)
        const unRangedAsset = await assets.getAsset(principal, tinyAssetId, {})
        expect(unRangedAsset?.status).toBe(200)
        expect((await assets.buildAssetVariants(scope, tinyDv, "var:tiny")).variantsWritten).toBe(0)
        await store.writer.unitOfWork((db) =>
          executePurgeCatalogTx({
            db,
            workspaceId: wsId,
            documentId: tinyDoc,
            tombstoneId: idGen.next("tmb"),
            nowIso: now,
            deletedBy: usrId,
          }),
        )
        const famTitle = store.writer.readOnly(
          (db) => (db.prepare("select title from chart_family where workspace_id = ? and id = ?").get(wsId, famId) as { title: string }).title,
        )
        expect(famTitle).toBe("Removed chart")
      } finally {
        await container.close()
      }
    } finally {
      store.close()
    }
  })
})
