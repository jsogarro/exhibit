import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import {
  createFastDeterministicPdfProcessor,
  createSimpleStage1Transport,
  drainWorkerJobs,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
  uploadPdfViaHttp,
} from "./helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

function snapshotBlobs(dataRoot: string): ReadonlyMap<string, Buffer> {
  const result = new Map<string, Buffer>()
  const blobsDir = path.join(dataRoot, "blobs")
  if (!existsSync(blobsDir)) return result
  const walk = (rel: string): void => {
    const full = path.join(blobsDir, rel)
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(nextRel)
      else if (entry.isFile()) result.set(nextRel, readFileSync(path.join(blobsDir, nextRel)))
    }
  }
  walk("")
  return result
}

function makeLabeledTransport(label: string) {
  return createSimpleStage1Transport(() =>
    makeStage1OkOutcome([
      {
        kind: "chart",
        title: `${label} Chart`,
        title_printed: true,
        summary: `${label} summary`,
        key_figures: ["10%"],
        box_2d: [100, 100, 500, 700],
      },
    ]),
  )
}

function assertRootPublished(rootDir: string): void {
  const db = new BetterSqlite3(path.join(rootDir, "catalog.db"), { readonly: true })
  try {
    const doc = db.prepare("select published_version_id from document limit 1").get() as { published_version_id: string | null } | undefined
    expect(doc?.published_version_id).toBeTruthy()
    expect(db.prepare("select count(*) as c from item_version where crop_sha256 is not null").get()).toEqual({ c: 1 })
  } finally {
    db.close()
  }
}

describe("ingest/data-roots", () => {
  it("AC-15: two data roots ingesting the same filename keep independent page images and crops", async () => {
    const rootA = mkdtempSync(path.join(os.tmpdir(), "exhibit-root-a-"))
    const rootB = mkdtempSync(path.join(os.tmpdir(), "exhibit-root-b-"))
    dirs.push(rootA, rootB)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(rootA, { clock })
    await prepareDataRoot(rootB, { clock })

    const pdfA = generateDistinctPagesPdf(["Root A Revenue 10%"])
    const pdfB = generateDistinctPagesPdf(["Root B Revenue 25%"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfA), ["Root A Revenue 10%"]],
      [sha256Hex(pdfB), ["Root B Revenue 25%"]],
    ])
    const cA = compose(loadConfig({ CS_DATA_ROOT: rootA }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: makeLabeledTransport("RootA"),
    })
    const cB = compose(loadConfig({ CS_DATA_ROOT: rootB }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: makeLabeledTransport("RootB"),
    })

    try {
      await uploadPdfViaHttp({ container: cA, filename: "shared.pdf", bytes: pdfA, idempotencyKey: "ac15-a-00000000001" })
      await uploadPdfViaHttp({ container: cB, filename: "shared.pdf", bytes: pdfB, idempotencyKey: "ac15-b-00000000001" })
      await drainWorkerJobs(cA)
      await drainWorkerJobs(cB)

      const blobsA = snapshotBlobs(rootA)
      const blobsB = snapshotBlobs(rootB)
      expect(blobsA.size).toBeGreaterThan(0)
      expect(blobsB.size).toBeGreaterThan(0)

      const dbA = new BetterSqlite3(path.join(rootA, "catalog.db"), { readonly: true })
      const dbB = new BetterSqlite3(path.join(rootB, "catalog.db"), { readonly: true })
      try {
        const pageA = dbA.prepare("select image_sha256 from page").get() as { image_sha256: string | null }
        const pageB = dbB.prepare("select image_sha256 from page").get() as { image_sha256: string | null }
        expect(pageA.image_sha256).toBeTruthy()
        expect(pageB.image_sha256).toBeTruthy()
        expect(pageA.image_sha256).not.toBe(pageB.image_sha256)

        const cropA = dbA.prepare("select crop_sha256 from item_version").get() as { crop_sha256: string | null }
        const cropB = dbB.prepare("select crop_sha256 from item_version").get() as { crop_sha256: string | null }
        expect(cropA.crop_sha256).toBeTruthy()
        expect(cropB.crop_sha256).toBeTruthy()
      } finally {
        dbA.close()
        dbB.close()
      }
    } finally {
      await cA.close()
      await cB.close()
    }
  })

  it("AC-15: deleting a document through CatalogStore and BlobStore in one root leaves the other unchanged", async () => {
    const rootA = mkdtempSync(path.join(os.tmpdir(), "exhibit-del-a-"))
    const rootB = mkdtempSync(path.join(os.tmpdir(), "exhibit-del-b-"))
    dirs.push(rootA, rootB)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    const prepA = await prepareDataRoot(rootA, { clock })
    await prepareDataRoot(rootB, { clock })

    const pdf = generateDistinctPagesPdf(["Identical PDF In Two Roots"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Identical PDF In Two Roots"]]])
    const cA = compose(loadConfig({ CS_DATA_ROOT: rootA }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: makeLabeledTransport("Same"),
    })
    const cB = compose(loadConfig({ CS_DATA_ROOT: rootB }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: makeLabeledTransport("Same"),
    })

    try {
      await uploadPdfViaHttp({ container: cA, filename: "same.pdf", bytes: pdf, idempotencyKey: "ac15-del-a-0000001" })
      await uploadPdfViaHttp({ container: cB, filename: "same.pdf", bytes: pdf, idempotencyKey: "ac15-del-b-0000001" })
      await drainWorkerJobs(cA)
      await drainWorkerJobs(cB)

      assertRootPublished(rootA)
      assertRootPublished(rootB)

      const blobsBBefore = snapshotBlobs(rootB)
      expect(blobsBBefore.size).toBeGreaterThan(0)

      // Delete document + referencing rows in rootA and run blobsGc in rootA
      const dbA = new BetterSqlite3(path.join(rootA, "catalog.db"))
      try {
        dbA.prepare("update document set published_version_id = null where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from item_version where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from item where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from asset where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from page where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from extraction_artifact where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from inbox_item where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from index_state where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from document_version where workspace_id = ?").run(prepA.defaultWorkspaceId)
        dbA.prepare("delete from document where workspace_id = ?").run(prepA.defaultWorkspaceId)
      } finally {
        dbA.close()
      }
      const gcRes = await cA.services.blobsGc.run("owner-ac15")
      expect(gcRes.deleted).toBeGreaterThan(0)

      // Byte-for-byte compare of rootB blobs
      const blobsBAfter = snapshotBlobs(rootB)
      expect(blobsBAfter.size).toBe(blobsBBefore.size)
      for (const [rel, beforeBytes] of blobsBBefore) {
        const afterBytes = blobsBAfter.get(rel)
        expect(afterBytes).toBeDefined()
        expect(afterBytes?.equals(beforeBytes)).toBe(true)
      }
    } finally {
      await cA.close()
      await cB.close()
    }
  })
})
