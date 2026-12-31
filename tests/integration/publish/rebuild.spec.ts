import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  parseCorrectionCellKey,
  parseCorrectionObservationKey,
} from "../../../core/application/projection/rebuild"
import { runCli } from "../../../cli/chart-search"
import type { CanonicalManifest } from "../../../core/domain/canonical/manifest.schema"
import type { CanonicalPage } from "../../../core/domain/canonical/page.schema"
import { createIdGen, type EntropySource } from "../../../core/domain/ids"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import type { SqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import type { WorkspaceScope } from "../../../core/application/ports/catalog"

const FIXTURES_DIR = path.resolve(process.cwd(), "tests/fixtures/canonical")

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

function loadPageFixture(name: string): CanonicalPage {
  return JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as CanonicalPage
}

describe("projection rebuild from canonical JSON", () => {
  it("AC-13: rebuild --projection from canonical JSON reproduces identical ids and row counts and re-applies correction rows", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-rebuild-"))
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const idGen = createIdGen(clock, seededEntropy(202))
    const prep = await prepareDataRoot(tmp, { clock, idGen })
    const config = loadConfig({ CS_DATA_ROOT: tmp }).config
    const container = compose(config, { clock, idGen, role: "worker" })
    const sqlite = container.catalog as SqliteCatalogStore
    const scope: WorkspaceScope = {
      workspaceId: prep.defaultWorkspaceId,
      actor: { kind: "user", userId: prep.localUserId },
      requestId: "req_w08_rebuild",
    }

    try {
      // Put PDF blob and create document + version
      const blobsLease = await container.leases.acquire("blobs", "rebuild-setup", 60_000)
      if (!blobsLease) throw new Error("no blobs lease")
      let pdfSha: string
      try {
        const ref = await container.blobs.put(
          scope,
          blobsLease,
          new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x39]),
          { mime: "application/pdf", maxBytes: 1024 * 1024 },
        )
        pdfSha = ref.sha256
      } finally {
        await container.leases.release("blobs", "rebuild-setup", blobsLease.epoch)
      }

      const { docId, dvId } = await container.catalog.unitOfWork(scope, async (tx) => {
        const src = await tx.sources.create(scope, {
          kind: "upload",
          name: "Uploads",
          configJson: "{}",
        })
        const doc = await tx.documents.upsertByLocator(scope, {
          sourceId: src.id,
          locator: "rebuild-fixture.pdf",
          title: "Rebuild Fixture",
        })
        const ver = await tx.versions.create(scope, {
          documentId: doc.id,
          versionNo: 1,
          pdfSha256: pdfSha,
          sizeBytes: 6,
          pageCount: 2,
          state: "extracting",
        })
        return { docId: doc.id, dvId: ver.id }
      })

      const tablePage = {
        ...loadPageFixture("table-page.json"),
        workspaceId: scope.workspaceId,
        documentId: docId,
        documentVersionId: dvId,
        textSha256: null,
        imageSha256: null,
      }
      tablePage.items[0].cropSha256 = null
      const chartPage = {
        ...loadPageFixture("chart-page.json"),
        workspaceId: scope.workspaceId,
        documentId: docId,
        documentVersionId: dvId,
        textSha256: null,
        imageSha256: null,
      }
      chartPage.items[0].cropSha256 = null

      const tableItmId = tablePage.items[0].itemId
      const tableItvId = tablePage.items[0].itemVersionId
      const chartItvId = chartPage.items[0].itemVersionId
      const chartSeriesId = chartPage.items[0].chart?.series[0].id
      if (!chartSeriesId) throw new Error("chart fixture missing series")

      const blobsLease2 = await container.leases.acquire("blobs", "rebuild-stage", 60_000)
      if (!blobsLease2) throw new Error("no blobs lease")
      try {
        const s1 = await container.publish.stagePage(scope, blobsLease2, tablePage)
        const s2 = await container.publish.stagePage(scope, blobsLease2, chartPage)
        const manifest: CanonicalManifest = {
          schema: "cs.extraction.doc/1",
          schemaVersion: 1,
          workspaceId: scope.workspaceId,
          documentId: docId,
          documentVersionId: dvId,
          versionNo: 1,
          pdfSha256: pdfSha,
          pageCount: 2,
          extractorFingerprint: "fp_v1_test_0001",
          routePolicyVersion: "routes-2026-12-24.1",
          renderer: { name: "poppler", version: "24.08.0", dpi: 120 },
          createdAt: clock.now().toISOString(),
          pages: [
            { pageNo: 1, status: "ok", pageBlobSha256: s1.blobSha256, artifactId: s1.artifactId, itemCount: 1 },
            { pageNo: 2, status: "ok", pageBlobSha256: s2.blobSha256, artifactId: s2.artifactId, itemCount: 1 },
          ],
        }
        await container.publish.finalizeStaging(scope, blobsLease2, manifest)
      } finally {
        await container.leases.release("blobs", "rebuild-stage", blobsLease2.epoch)
      }

      const pub = await container.publish.publishVersion(scope, {
        documentVersionId: dvId,
        ownerId: "worker-rebuild",
      })
      expect(pub.status).toBe("published")

      // Seed P-class rows with composite FKs to item, item_version, and series (V4A-60)
      // plus fixture correction rows for cell, observation, and item_field!
      await sqlite.writer.write((db) => {
        const nowIso = clock.now().toISOString()
        const colId = idGen.next("col")
        const cmbId = idGen.next("cmb")
        db.prepare(
          `insert into collection (workspace_id, id, name, owner_id, created_at, updated_at)
           values (?, ?, 'Saved', ?, ?, ?)`,
        ).run(scope.workspaceId, colId, prep.localUserId, nowIso, nowIso)
        db.prepare(
          `insert into collection_member (workspace_id, collection_id, id, member_type, item_id, pinned_item_version_id, position, added_by, added_at)
           values (?, ?, ?, 'item', ?, ?, 0, ?, ?)`,
        ).run(scope.workspaceId, colId, cmbId, tableItmId, tableItvId, prep.localUserId, nowIso)

        const cmtId = idGen.next("cmt")
        db.prepare(
          `insert into comment (workspace_id, id, target_type, target_id, item_version_id, author_id, body, created_at)
           values (?, ?, 'item', ?, ?, ?, 'Check 2025 revenue', ?)`,
        ).run(scope.workspaceId, cmtId, tableItmId, tableItvId, prep.localUserId, nowIso)

        // Active corrections: cell r1c2 (120.5 -> 125.0), observation ser0:1 (4.25 -> 4.50), item_field title
        db.prepare(
          `insert into correction (workspace_id, id, item_version_id, target_type, target_key, old_value_json, new_value_json, reason, author_id, status, created_at)
           values (?, ?, ?, 'cell', 'r1c2', ?, ?, 'Revised filing', ?, 'active', ?)`,
        ).run(
          scope.workspaceId,
          idGen.next("cor"),
          tableItvId,
          JSON.stringify({ text: "120.5", num: 120.5 }),
          JSON.stringify({ text: "125.0", num: 125.0 }),
          prep.localUserId,
          nowIso,
        )
        db.prepare(
          `insert into correction (workspace_id, id, item_version_id, target_type, target_key, old_value_json, new_value_json, reason, author_id, status, created_at)
           values (?, ?, ?, 'observation', ?, ?, ?, 'Verified axis label', ?, 'active', ?)`,
        ).run(
          scope.workspaceId,
          idGen.next("cor"),
          chartItvId,
          `${chartSeriesId}:1`,
          JSON.stringify({ y_num: 4.25, status: "interpolated" }),
          JSON.stringify({ y_num: 4.5, status: "labelled" }),
          prep.localUserId,
          nowIso,
        )
        db.prepare(
          `insert into correction (workspace_id, id, item_version_id, target_type, target_key, old_value_json, new_value_json, reason, author_id, status, created_at)
           values (?, ?, ?, 'item_field', 'title', ?, ?, 'Fix typo', ?, 'active', ?)`,
        ).run(
          scope.workspaceId,
          idGen.next("cor"),
          chartItvId,
          JSON.stringify("Policy Rate Trajectory"),
          JSON.stringify("Central Bank Policy Rate Trajectory"),
          prep.localUserId,
          nowIso,
        )

        // Corrupt projected D-class rows in place to prove rebuild restores from canonical JSON + corrections
        db.prepare("update item_version set title = 'STALE' where workspace_id = ?").run(scope.workspaceId)
        db.prepare("update table_cell set num = -999, text = 'CORRUPT' where workspace_id = ? and r = 1 and c = 1").run(
          scope.workspaceId,
        )
        db.prepare("update observation set y_num = -999 where workspace_id = ? and x_ord = 0").run(
          scope.workspaceId,
        )
      })

      const beforeCounts = sqlite.writer.readOnly((db) => ({
        items: (db.prepare("select id from item where workspace_id = ? order by id").all(scope.workspaceId) as { id: string }[]).map((r) => r.id),
        itemVersions: (db.prepare("select id from item_version where workspace_id = ? order by id").all(scope.workspaceId) as { id: string }[]).map((r) => r.id),
        cells: (db.prepare("select count(*) as n from table_cell where workspace_id = ?").get(scope.workspaceId) as { n: number }).n,
        observations: (db.prepare("select count(*) as n from observation where workspace_id = ?").get(scope.workspaceId) as { n: number }).n,
      }))

      // Run rebuild --projection
      const result = await container.projection.rebuild({ workspaceId: scope.workspaceId })
      expect(result.versionsRebuilt).toBe(1)
      expect(result.pagesRebuilt).toBe(2)
      expect(result.itemsRebuilt).toBe(2)
      expect(result.correctionsApplied).toBe(3)

      const after = sqlite.writer.readOnly((db) => ({
        items: (db.prepare("select id from item where workspace_id = ? order by id").all(scope.workspaceId) as { id: string }[]).map((r) => r.id),
        itemVersions: (db.prepare("select id from item_version where workspace_id = ? order by id").all(scope.workspaceId) as { id: string }[]).map((r) => r.id),
        cells: (db.prepare("select count(*) as n from table_cell where workspace_id = ?").get(scope.workspaceId) as { n: number }).n,
        observations: (db.prepare("select count(*) as n from observation where workspace_id = ?").get(scope.workspaceId) as { n: number }).n,
        restoredCell: db
          .prepare("select text, num from table_cell where workspace_id = ? and item_version_id = ? and r = 1 and c = 1")
          .get(scope.workspaceId, tableItvId) as { text: string; num: number },
        correctedCell: db
          .prepare("select text, num, source from table_cell where workspace_id = ? and item_version_id = ? and r = 1 and c = 2")
          .get(scope.workspaceId, tableItvId) as { text: string; num: number; source: string },
        restoredObs: db
          .prepare("select y_num from observation where workspace_id = ? and series_id = ? and x_ord = 0")
          .get(scope.workspaceId, chartSeriesId) as { y_num: number },
        correctedObs: db
          .prepare("select y_num, status from observation where workspace_id = ? and series_id = ? and x_ord = 1")
          .get(scope.workspaceId, chartSeriesId) as { y_num: number; status: string },
        tableTitle: (db
          .prepare("select title from item_version where workspace_id = ? and id = ?")
          .get(scope.workspaceId, tableItvId) as { title: string }).title,
        chartTitle: (db
          .prepare("select title from item_version where workspace_id = ? and id = ?")
          .get(scope.workspaceId, chartItvId) as { title: string }).title,
        fkErrors: db.pragma("foreign_key_check") as unknown[],
      }))

      expect(after.items).toEqual(beforeCounts.items)
      expect(after.itemVersions).toEqual(beforeCounts.itemVersions)
      expect(after.cells).toBe(beforeCounts.cells)
      expect(after.observations).toBe(beforeCounts.observations)
      expect(after.restoredCell).toEqual({ text: "100.0", num: 100.0 })
      expect(after.correctedCell).toEqual({ text: "125.0", num: 125.0, source: "manual" })
      expect(after.restoredObs.y_num).toBe(2.5)
      expect(after.correctedObs).toEqual({ y_num: 4.5, status: "labelled" })
      expect(after.tableTitle).toBe("Consolidated Revenue and Operating Income")
      expect(after.chartTitle).toBe("Central Bank Policy Rate Trajectory")
      expect(after.fkErrors).toEqual([])

      // CLI `rebuild --projection` runs cleanly and rejects missing flag
      const prevDataRoot = process.env.CS_DATA_ROOT
      process.env.CS_DATA_ROOT = tmp
      try {
        expect(await runCli(["rebuild"])).toBe(1)
        expect(await runCli(["rebuild", "--projection", "--workspace", scope.workspaceId])).toBe(0)
      } finally {
        if (prevDataRoot === undefined) {
          delete process.env.CS_DATA_ROOT
        } else {
          process.env.CS_DATA_ROOT = prevDataRoot
        }
      }

      // Correction key parsers handle colon format, dotted id format, and invalid keys
      expect(parseCorrectionCellKey("itv_01J00000000000000000000001.r2c3")).toEqual({ row: 2, col: 3 })
      expect(parseCorrectionCellKey("4:5")).toEqual({ row: 4, col: 5 })
      expect(parseCorrectionCellKey("bad-key")).toBeNull()
      expect(parseCorrectionObservationKey("bad-obs")).toBeNull()
    } finally {
      await container.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
