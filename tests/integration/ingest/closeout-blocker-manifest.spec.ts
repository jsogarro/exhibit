import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"
import {
  authHeaders,
  createFastDeterministicPdfProcessor,
  createSimpleStage1Transport,
  drainWorkerJobs,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
  TEST_TOKEN,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

async function searchTitles(dispatch: ReturnType<typeof createV1Dispatcher>, query: string): Promise<string[]> {
  const res = await dispatch(
    new Request(`http://127.0.0.1:3000/v1/search?q=${encodeURIComponent(query)}&mode=keyword`, {
      headers: authHeaders(),
    }),
  )
  const body = (await res.json()) as { data: { title: string }[] }
  return body.data.map((h) => h.title)
}

describe("ingest/closeout-blocker-manifest", () => {
  it("refreshes published manifest and search index without masking error when page 2 persistence throws in first batch after page 1 commits", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b1a-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["BatchOne Persist Page One", "BatchOne Persist Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const titles = ["BatchFailOldP1", "BatchFailOldP2", "BatchFailNewP1", "BatchFailNewP2"]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "BatchFailNewP2"
      callNo += 1
      return makeStage1OkOutcome([
        { kind: "chart", title, title_printed: true, summary: "Batch failure test", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "first-batch-fail.pdf", bytes: pdf, idempotencyKey: "b1a-batch-fail-00001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const dbBefore = new BetterSqlite3(path.join(dir, "catalog.db"))
      const dv = dbBefore.prepare("select id, document_id, manifest_sha256 from document_version limit 1").get() as {
        id: string
        document_id: string
        manifest_sha256: string
      }
      dbBefore.exec(
        `create trigger fail_p2_live_upsert
         before insert on item_version
         when new.page_no = 2 and new.title = 'BatchFailNewP2'
         begin
           select raise(abort, 'simulated_p2_persist_failure');
         end;`,
      )
      dbBefore.close()

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      const { jobId } = (await retryRes.json()) as { jobId: string }

      // Execute exactly one attempt: page 1 commits, page 2 throws in the same first batch
      await drainWorkerJobs(container, 1)

      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const jobRow = dbAfter.prepare("select error_json from job where id = ?").get(jobId) as { error_json: string | null }
      const dvAfter = dbAfter.prepare("select state, manifest_sha256 from document_version where id = ?").get(dv.id) as {
        state: string
        manifest_sha256: string
      }
      dbAfter.close()

      expect(jobRow.error_json).toContain("simulated_p2_persist_failure")
      expect(dvAfter.state).toBe("published")
      expect(dvAfter.manifest_sha256).not.toBe(dv.manifest_sha256)

      expect(await searchTitles(dispatch, "BatchFailNewP1")).toEqual(["BatchFailNewP1"])
      expect(await searchTitles(dispatch, "BatchFailOldP1")).toEqual([])
      expect(await searchTitles(dispatch, "BatchFailOldP2")).toEqual(["BatchFailOldP2"])

      await container.projection.rebuild({ workspaceId: prep.defaultWorkspaceId, documentVersionId: dv.id as never })
      const dbRebuilt = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const liveAfterRebuild = (
        dbRebuilt.prepare("select title from item_version where document_version_id = ? and status = 'live' order by page_no asc").all(dv.id) as {
          title: string
        }[]
      ).map((r) => r.title)
      dbRebuilt.close()
      expect(liveAfterRebuild).toEqual(["BatchFailNewP1", "BatchFailOldP2"])
    } finally {
      await container.close()
    }
  })

  it("refreshes published manifest and search index without masking error when asset recording fails immediately after page 1 upsert", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-blocker-b1b-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    const prep = await prepareDataRoot(dir, { clock })

    const pages = ["AssetFail Page One", "AssetFail Page Two"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let callNo = 0
    const titles = ["AssetFailOldP1", "AssetFailOldP2", "AssetFailNewP1", "AssetFailNewP2"]
    const transport = createSimpleStage1Transport(() => {
      const title = titles[callNo] ?? "AssetFailNewP2"
      callNo += 1
      return makeStage1OkOutcome([
        { kind: "chart", title, title_printed: true, summary: "Asset failure test", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const up = await uploadPdfViaHttp({ container, filename: "asset-fail.pdf", bytes: pdf, idempotencyKey: "b1b-asset-fail-00001" })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const dbBefore = new BetterSqlite3(path.join(dir, "catalog.db"))
      const dv = dbBefore.prepare("select id, document_id, manifest_sha256 from document_version limit 1").get() as {
        id: string
        document_id: string
        manifest_sha256: string
      }
      dbBefore.exec(
        `create trigger fail_p1_asset_record
         before insert on asset
         when new.page_no = 1
         begin
           select raise(abort, 'simulated_asset_record_failure');
         end;`,
      )
      dbBefore.close()

      const retryRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/documents/${dv.document_id}/versions/${dv.id}/retry`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({}),
        }),
      )
      expect(retryRes.status).toBe(202)
      const { jobId } = (await retryRes.json()) as { jobId: string }

      // Execute one attempt: page 1 upsertLiveRetryPage commits, then recordPageAssets throws
      await drainWorkerJobs(container, 1)

      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const jobRow = dbAfter.prepare("select error_json from job where id = ?").get(jobId) as { error_json: string | null }
      const dvAfter = dbAfter.prepare("select state, manifest_sha256 from document_version where id = ?").get(dv.id) as {
        state: string
        manifest_sha256: string
      }
      dbAfter.close()

      expect(jobRow.error_json).toContain("simulated_asset_record_failure")
      expect(dvAfter.state).toBe("published")
      expect(dvAfter.manifest_sha256).not.toBe(dv.manifest_sha256)

      expect(await searchTitles(dispatch, "AssetFailNewP1")).toEqual(["AssetFailNewP1"])
      expect(await searchTitles(dispatch, "AssetFailOldP1")).toEqual([])
      expect(await searchTitles(dispatch, "AssetFailOldP2")).toEqual(["AssetFailOldP2"])

      await container.projection.rebuild({ workspaceId: prep.defaultWorkspaceId, documentVersionId: dv.id as never })
      const dbRebuilt = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const liveAfterRebuild = (
        dbRebuilt.prepare("select title from item_version where document_version_id = ? and status = 'live' order by page_no asc").all(dv.id) as {
          title: string
        }[]
      ).map((r) => r.title)
      dbRebuilt.close()
      expect(liveAfterRebuild).toEqual(["AssetFailNewP1", "AssetFailOldP2"])
    } finally {
      await container.close()
    }
  })
})
