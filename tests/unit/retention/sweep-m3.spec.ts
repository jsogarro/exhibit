import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { runRetentionSweep } from "../../../core/application/retention/sweep"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Id } from "../../../core/domain/ids"

const DAY_MS = 86_400_000

describe("retention/sweep-m3", () => {
  it("AC-128@M3: settled or released reservations 7 d, ledger 400 d, blobs of all but the last 3 superseded versions, rejected or expired inbox rows 30 d", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-ret-m3-"))
    const dataRoot = path.join(tmp, "data")
    try {
      const baseNow = new Date("2026-12-24T12:00:00.000Z")
      const clock = { now: () => baseNow }
      const idGen = createNodeIdGen(clock)
      const prep = await prepareDataRoot(dataRoot, { clock, idGen })
      const store = createSqliteCatalogStore({ dbPath: prep.catalogPath, clock, idGen, role: "worker" })
      const container = compose(loadConfig({ CS_DATA_ROOT: dataRoot }).config, {
        clock,
        idGen,
        role: "worker",
      })
      const db = new BetterSqlite3(prep.catalogPath)

      try {
        const ws = prep.defaultWorkspaceId
        const user = prep.localUserId
        const isoAt = (daysAgo: number) => new Date(baseNow.getTime() - daysAgo * DAY_MS).toISOString()

        // 1. Reservations: settled (8d -> delete), released (8d -> delete), settled (7d boundary -> keep),
        //    settled (6d -> keep), held (10d -> NEVER delete)
        const rsvOldSettled = idGen.next("rsv")
        const rsvOldReleased = idGen.next("rsv")
        const rsvBoundary = idGen.next("rsv")
        const rsvYoung = idGen.next("rsv")
        const rsvOldHeld = idGen.next("rsv")
        const insRsv = db.prepare(
          `insert into usage_reservation (workspace_id, id, task, micros, state, created_at, expires_at)
           values (?, ?, 'extract.page.detect', 1000, ?, ?, ?)`,
        )
        insRsv.run(ws, rsvOldSettled, "settled", isoAt(8), isoAt(8))
        insRsv.run(ws, rsvOldReleased, "released", isoAt(8), isoAt(8))
        insRsv.run(ws, rsvBoundary, "settled", isoAt(7), isoAt(7))
        insRsv.run(ws, rsvYoung, "settled", isoAt(6), isoAt(6))
        insRsv.run(ws, rsvOldHeld, "held", isoAt(10), isoAt(-1))

        // 2. Usage ledger: 401d -> delete; 400d boundary -> keep; 10d -> keep
        const ldgOld = idGen.next("ldg")
        const ldgBoundary = idGen.next("ldg")
        const ldgYoung = idGen.next("ldg")
        const insLdg = db.prepare(
          `insert into usage_ledger (
             workspace_id, id, request_id, task, source, rule_table_version, rule_id, model_requested,
             cache_hit, cost_micros, cost_source, status, created_at
           ) values (?, ?, 'req', 'extract.page.detect', 'job', 'tv1', 'r1', 'm1', 0, 100, 'estimated', 'ok', ?)`,
        )
        insLdg.run(ws, ldgOld, isoAt(401))
        insLdg.run(ws, ldgBoundary, isoAt(400))
        insLdg.run(ws, ldgYoung, isoAt(10))

        // 3. Inbox rows: rejected (31d -> delete), expired (31d -> delete), rejected (30d boundary -> keep),
        //    expired (15d -> keep), ready (60d -> keep)
        const srcId = idGen.next("src")
        db.prepare("insert into source (workspace_id, id, kind, name, config_json, created_at) values (?, ?, 'upload', 'u', '{}', ?)")
          .run(ws, srcId, isoAt(100))
        const upOldRej = idGen.next("up")
        const upOldExp = idGen.next("up")
        const upBoundRej = idGen.next("up")
        const upYoungExp = idGen.next("up")
        const upOldReady = idGen.next("up")
        const insUp = db.prepare(
          `insert into inbox_item (workspace_id, id, source_id, locator, filename, state, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        insUp.run(ws, upOldRej, srcId, "a.pdf", "a.pdf", "rejected", isoAt(31), isoAt(31))
        insUp.run(ws, upOldExp, srcId, "b.pdf", "b.pdf", "expired", isoAt(31), isoAt(31))
        insUp.run(ws, upBoundRej, srcId, "c.pdf", "c.pdf", "rejected", isoAt(30), isoAt(30))
        insUp.run(ws, upYoungExp, srcId, "d.pdf", "d.pdf", "expired", isoAt(15), isoAt(15))
        insUp.run(ws, upOldReady, srcId, "e.pdf", "e.pdf", "ready", isoAt(60), isoAt(60))

        // 4. Superseded version blobs: 6 superseded versions (v1..v6) + 1 published (v7).
        //    v1 is unpinned (prune), v2 is pinned by a comment (KEEP), v3 is unpinned (prune),
        //    v4, v5, v6 are the last 3 superseded versions (KEEP), v7 is published (KEEP).
        const docId = idGen.next("doc")
        const itemId = idGen.next("itm")
        db.prepare("insert into document (workspace_id, id, source_id, locator, created_at) values (?, ?, ?, 'multi.pdf', ?)")
          .run(ws, docId, srcId, isoAt(50))
        db.prepare("insert into item (workspace_id, id, document_id, kind, created_at) values (?, ?, ?, 'chart', ?)")
          .run(ws, itemId, docId, isoAt(50))

        const scope = { workspaceId: ws, actor: { kind: "system" as const, component: "test" }, requestId: "req-m3" }
        const lease = await container.leases.acquire("blobs", "owner-seed", 60_000)
        if (!lease) throw new Error("expected blobs lease")

        const versionIds: Id<"dv">[] = []
        const itemVersionIds: Id<"itv">[] = []
        const imgShas: string[] = []
        const textShas: string[] = []
        const cropShas: string[] = []
        const pdfShas: string[] = []
        const manifestShas: string[] = []

        for (let v = 1; v <= 7; v += 1) {
          const dvId = idGen.next("dv")
          const itvId = idGen.next("itv")
          const artId = idGen.next("art")
          const pdfRef = await container.blobs.put(scope, lease, new TextEncoder().encode(`pdf-v${String(v)}`), { mime: "application/pdf", maxBytes: 1024 })
          const manRef = await container.blobs.put(scope, lease, new TextEncoder().encode(`{"v":${String(v)}}`), { mime: "application/json", maxBytes: 1024 })
          const imgRef = await container.blobs.put(scope, lease, new TextEncoder().encode(`img-v${String(v)}`), { mime: "image/jpeg", maxBytes: 1024 })
          const txtRef = await container.blobs.put(scope, lease, new TextEncoder().encode(`txt-v${String(v)}`), { mime: "text/plain", maxBytes: 1024 })
          const cropRef = await container.blobs.put(scope, lease, new TextEncoder().encode(`crop-v${String(v)}`), { mime: "image/jpeg", maxBytes: 1024 })

          const state = v === 7 ? "published" : "superseded"
          const itemStatus = v === 7 ? "live" : "superseded"
          const ts = isoAt(50 - v)

          db.prepare(
            `insert into document_version (workspace_id, id, document_id, version_no, pdf_sha256, manifest_sha256, size_bytes, page_count, state, created_at, superseded_at, published_at)
             values (?, ?, ?, ?, ?, ?, 10, 1, ?, ?, ?, ?)`,
          ).run(ws, dvId, docId, v, pdfRef.sha256, manRef.sha256, state, ts, state === "superseded" ? ts : null, ts)
          db.prepare(
            `insert into extraction_artifact (workspace_id, id, extractor_fingerprint, render_sha256, schema_version, blob_sha256, status, created_at)
             values (?, ?, 'fp1', ?, 1, ?, 'ok', ?)`,
          ).run(ws, artId, imgRef.sha256, manRef.sha256, ts)
          db.prepare(
            `insert into page (workspace_id, document_version_id, page_no, has_text, text_sha256, image_sha256, render_sha256, status, artifact_id)
             values (?, ?, 1, 1, ?, ?, ?, 'ok', ?)`,
          ).run(ws, dvId, txtRef.sha256, imgRef.sha256, imgRef.sha256, artId)
          db.prepare(
            `insert into item_version (workspace_id, id, item_id, document_version_id, page_no, ordinal, kind, title, title_printed, summary, crop_sha256, search_text, extraction_method, status, created_at)
             values (?, ?, ?, ?, 1, 0, 'chart', ?, 1, 'sum', ?, 'search', 'stage1-vlm', ?, ?)`,
          ).run(ws, itvId, itemId, dvId, `Title v${String(v)}`, cropRef.sha256, itemStatus, ts)
          db.prepare(
            `insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, created_at)
             values (?, ?, ?, 'page', ?, 'image/jpeg', 1, ?)`,
          ).run(ws, idGen.next("ast"), dvId, imgRef.sha256, ts)
          db.prepare(
            `insert into asset (workspace_id, id, document_version_id, kind, sha256, mime, page_no, created_at)
             values (?, ?, ?, 'crop', ?, 'image/jpeg', 1, ?)`,
          ).run(ws, idGen.next("ast"), dvId, cropRef.sha256, ts)

          versionIds.push(dvId)
          itemVersionIds.push(itvId)
          imgShas.push(imgRef.sha256)
          textShas.push(txtRef.sha256)
          cropShas.push(cropRef.sha256)
          pdfShas.push(pdfRef.sha256)
          manifestShas.push(manRef.sha256)
        }
        await container.leases.release("blobs", "owner-seed", lease.epoch)

        db.prepare("update document set published_version_id = ? where workspace_id = ? and id = ?").run(versionIds[6], ws, docId)
        // Pin v2 via a comment referencing its item_version_id
        db.prepare(
          `insert into comment (workspace_id, id, target_type, target_id, item_version_id, author_id, body, created_at)
           values (?, ?, 'item', ?, ?, ?, 'Pinned note', ?)`,
        ).run(ws, idGen.next("cmt"), itemId, itemVersionIds[1], user, isoAt(40))

        // Run retention sweep
        const res = await runRetentionSweep({ catalog: store, clock })

        expect(res.deleted.reservations).toBe(2)
        expect(res.deleted.usageLedger).toBe(1)
        expect(res.deleted.inboxItems).toBe(2)
        expect(res.deleted.supersededVersionsPruned).toBe(2) // v1 and v3 pruned; v2 pinned; v4,v5,v6 last 3 kept

        // Reservations check
        const remRsv = (db.prepare("select id from usage_reservation").all() as { id: string }[]).map((r) => r.id)
        expect(remRsv).not.toContain(rsvOldSettled)
        expect(remRsv).not.toContain(rsvOldReleased)
        expect(remRsv).toContain(rsvBoundary)
        expect(remRsv).toContain(rsvYoung)
        expect(remRsv).toContain(rsvOldHeld)

        // Ledger check
        const remLdg = (db.prepare("select id from usage_ledger").all() as { id: string }[]).map((r) => r.id)
        expect(remLdg).not.toContain(ldgOld)
        expect(remLdg).toContain(ldgBoundary)
        expect(remLdg).toContain(ldgYoung)

        // Inbox check
        const remInbox = (db.prepare("select id from inbox_item").all() as { id: string }[]).map((r) => r.id)
        expect(remInbox).not.toContain(upOldRej)
        expect(remInbox).not.toContain(upOldExp)
        expect(remInbox).toContain(upBoundRej)
        expect(remInbox).toContain(upYoungExp)
        expect(remInbox).toContain(upOldReady)

        // v1 (idx 0) and v3 (idx 2): image_sha256, text_sha256, crop_sha256 nulled & assets deleted; PDF & manifest kept
        for (const prunedIdx of [0, 2]) {
          const pRow = db.prepare("select image_sha256, text_sha256 from page where document_version_id = ?").get(versionIds[prunedIdx]) as { image_sha256: string | null; text_sha256: string | null }
          expect(pRow.image_sha256).toBeNull()
          expect(pRow.text_sha256).toBeNull()
          const ivRow = db.prepare("select crop_sha256 from item_version where document_version_id = ?").get(versionIds[prunedIdx]) as { crop_sha256: string | null }
          expect(ivRow.crop_sha256).toBeNull()
          expect(db.prepare("select count(*) as c from asset where document_version_id = ?").get(versionIds[prunedIdx])).toEqual({ c: 0 })
          const dvRow = db.prepare("select pdf_sha256, manifest_sha256 from document_version where id = ?").get(versionIds[prunedIdx]) as { pdf_sha256: string; manifest_sha256: string }
          expect(dvRow.pdf_sha256).toBe(pdfShas[prunedIdx])
          expect(dvRow.manifest_sha256).toBe(manifestShas[prunedIdx])
        }

        // v2 (pinned, idx 1) and v4,v5,v6 (last 3, idx 3..5) keep their image/crop/assets
        for (const keptIdx of [1, 3, 4, 5, 6]) {
          const pRow = db.prepare("select image_sha256, text_sha256 from page where document_version_id = ?").get(versionIds[keptIdx]) as { image_sha256: string | null; text_sha256: string | null }
          expect(pRow.image_sha256).toBe(imgShas[keptIdx])
          expect(pRow.text_sha256).toBe(textShas[keptIdx])
          const ivRow = db.prepare("select crop_sha256 from item_version where document_version_id = ?").get(versionIds[keptIdx]) as { crop_sha256: string | null }
          expect(ivRow.crop_sha256).toBe(cropShas[keptIdx])
          expect(db.prepare("select count(*) as c from asset where document_version_id = ?").get(versionIds[keptIdx])).toEqual({ c: 2 })
        }

        // Run blobs.gc -> frees pruned page/text/crop blobs while keeping PDF and canonical JSON!
        const gcRes = await container.services.blobsGc.run("owner-gc-m3")
        expect(gcRes.deleted).toBe(6) // 2 pruned versions * (img + text + crop) = 6 blobs
        expect(await container.blobs.exists(scope, imgShas[0])).toBe(false)
        expect(await container.blobs.exists(scope, cropShas[0])).toBe(false)
        expect(await container.blobs.exists(scope, textShas[0])).toBe(false)
        expect(await container.blobs.exists(scope, pdfShas[0])).toBe(true)
        expect(await container.blobs.exists(scope, manifestShas[0])).toBe(true)
        expect(await container.blobs.exists(scope, imgShas[1])).toBe(true) // pinned v2 survives!

        // Pruned superseded item_version still resolves with supersededBy = live v7, and null image/crop!
        const principal = await container.localPrincipal.getLocalPrincipal()
        const resolved = await container.services.items?.resolveVersion(principal, itemVersionIds[0])
        expect(resolved).not.toBeNull()
        expect(resolved?.supersededBy).toBe(itemVersionIds[6])
        expect(resolved?.cropSha256).toBeNull()
        expect(resolved?.pageImageSha256).toBeNull()
      } finally {
        db.close()
        await container.close()
        store.close()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
