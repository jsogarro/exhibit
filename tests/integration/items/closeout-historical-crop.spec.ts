import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { crc32 } from "node:zlib"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { parsePngTextChunks } from "../../../core/domain/export/png-text"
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
} from "../ingest/helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("items/closeout-historical-crop (F7 + Perf-1)", () => {
  it("returns versioned PNG cropUrl on historical source/data for retired items and forwards versionId on downloadable crop", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-closeout-f7-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-31T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfV1 = generateDistinctPagesPdf(["V1 Retired Chart Content"])
    const pdfV2 = generateDistinctPagesPdf(["V2 Replacement Table Content"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["V1 Retired Chart Content"]],
      [sha256Hex(pdfV2), ["V2 Replacement Table Content"]],
    ])
    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      if (callNo === 1) {
        return makeStage1OkOutcome([
          { kind: "chart", title: "Retired V1 Chart", title_printed: true, summary: "V1 only", key_figures: ["1"], box_2d: [100, 100, 400, 700] },
        ])
      }
      return makeStage1OkOutcome([
        { kind: "table", title: "Replacement V2 Table", title_printed: true, summary: "V2 only", key_figures: ["2"], box_2d: [100, 100, 400, 700] },
      ])
    })

    const container = compose(
      loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20", CS_MODEL_BASE_URL: "http://127.0.0.1:18080/v1" }).config,
      { clock, role: "worker", pdf: createFastDeterministicPdfProcessor(pageMap), gatewayTransport: transport },
    )
    const dispatch = createV1Dispatcher({ routes: V1_ROUTES, port: "3000", container, getLocalToken: () => TEST_TOKEN })

    try {
      const principal = await container.localPrincipal.getLocalPrincipal()
      expect(await container.services.search?.hasLiveItems(principal)).toBe(false)

      const up1 = await uploadPdfViaHttp({ container, filename: "series.pdf", bytes: pdfV1, idempotencyKey: "f7-v1-upload-0000001" })
      expect(up1.status).toBe(202)
      await drainWorkerJobs(container)

      const up2 = await uploadPdfViaHttp({ container, filename: "series.pdf", bytes: pdfV2, idempotencyKey: "f7-v2-upload-0000002" })
      expect(up2.status).toBe(202)
      await drainWorkerJobs(container)

      expect(await container.services.search?.hasLiveItems(principal)).toBe(true)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      const retired = db
        .prepare("select id, item_id, status from item_version where title = 'Retired V1 Chart'")
        .get() as { id: string; item_id: string; status: string }
      db.close()
      expect(retired.status).toBe("superseded")

      const expectedCropUrl = `/v1/items/${retired.item_id}/export?format=png&view=crop&version=${retired.id}`

      const srcRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${retired.item_id}/source?version=${retired.id}`, { headers: authHeaders() }),
      )
      expect(srcRes.status).toBe(200)
      const srcBody = (await srcRes.json()) as { cropUrl: string }
      expect(srcBody.cropUrl).toBe(expectedCropUrl)

      const cropRes = await dispatch(new Request(`http://127.0.0.1:3000${srcBody.cropUrl}`, { headers: authHeaders() }))
      expect(cropRes.status).toBe(200)
      const pngBytes = new Uint8Array(await cropRes.arrayBuffer())
      const chunks = parsePngTextChunks(pngBytes, (b) => crc32(b))
      expect(chunks.find((c) => c.keyword === "ItemVersion")?.text).toBe(retired.id)

      const dataRes = await dispatch(
        new Request(`http://127.0.0.1:3000/v1/items/${retired.item_id}/data?version=${retired.id}`, { headers: authHeaders() }),
      )
      expect(dataRes.status).toBe(200)
      const dataBody = (await dataRes.json()) as { cropUrl: string }
      expect(dataBody.cropUrl).toBe(expectedCropUrl)

      const dlCrop = await container.services.assets?.getItemCrop(principal, retired.item_id, {
        download: true,
        versionId: retired.id,
      })
      expect(dlCrop?.status).toBe(200)
    } finally {
      await container.close()
    }
  })
})
