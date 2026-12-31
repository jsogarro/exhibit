import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import type { Id } from "../../../core/domain/ids"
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

describe("ingest/identity", () => {
  it("AC-11@M3: identical bytes twice give the same document and version; a changed PDF gives the same document and a new version", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-id-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfV1 = generateDistinctPagesPdf(["Revenue Q1 2024: 4.2%"])
    const pdfV2 = generateDistinctPagesPdf(["Revenue Q2 2024: 5.1%"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["Revenue Q1 2024: 4.2%"]],
      [sha256Hex(pdfV2), ["Revenue Q2 2024: 5.1%"]],
    ])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Quarterly Revenue Growth",
          title_printed: true,
          summary: "Revenue growth trend",
          key_figures: ["4.2%"],
          box_2d: [100, 100, 500, 800],
        },
      ]),
    )
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      const up1 = await uploadPdfViaHttp({
        container,
        filename: "report.pdf",
        bytes: pdfV1,
        idempotencyKey: "id-v1-first-0000001",
      })
      expect(up1.status).toBe(202)
      await drainWorkerJobs(container)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const docsAfterV1 = db.prepare("select id, published_version_id from document").all() as {
          id: string
          published_version_id: string | null
        }[]
        expect(docsAfterV1).toHaveLength(1)
        expect(docsAfterV1[0].published_version_id).toBeTruthy()
        const docId = docsAfterV1[0].id
        const v1Id = docsAfterV1[0].published_version_id

        // Identical bytes twice -> duplicate, same document and same version
        const upDup = await uploadPdfViaHttp({
          container,
          filename: "report.pdf",
          bytes: pdfV1,
          idempotencyKey: "id-v1-second-000001",
        })
        expect(upDup.status).toBe(409)
        expect(upDup.body.code).toBe("duplicate")
        expect(db.prepare("select count(*) as c from document_version").get()).toEqual({ c: 1 })

        // Changed PDF at same filename -> same document, new version (version_no = 2)
        const up2 = await uploadPdfViaHttp({
          container,
          filename: "report.pdf",
          bytes: pdfV2,
          idempotencyKey: "id-v2-first-0000001",
        })
        expect(up2.status).toBe(202)
        await drainWorkerJobs(container)

        const docsAfterV2 = db.prepare("select id, published_version_id from document").all() as {
          id: string
          published_version_id: string | null
        }[]
        expect(docsAfterV2).toHaveLength(1)
        expect(docsAfterV2[0].id).toBe(docId)
        expect(docsAfterV2[0].published_version_id).not.toBe(v1Id)
        expect(db.prepare("select count(*) as c from document_version").get()).toEqual({ c: 2 })
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-11@M3: unchanged items keep item_id and a superseded item version resolves with supersededBy", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-id-super-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    // Different page text -> different render_sha256, so extractor runs again,
    // but the item on the page is unchanged and must keep its item_id through matching/items.ts
    const pdfV1 = generateDistinctPagesPdf(["Footer Draft 1 - Revenue Chart"])
    const pdfV2 = generateDistinctPagesPdf(["Footer Final 2 - Revenue Chart"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["Footer Draft 1 - Revenue Chart"]],
      [sha256Hex(pdfV2), ["Footer Final 2 - Revenue Chart"]],
    ])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Quarterly Revenue Growth",
          title_printed: true,
          summary: "Revenue grew steadily to 4.2%",
          key_figures: ["4.2%"],
          box_2d: [100, 100, 500, 800],
        },
      ]),
    )
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "annual.pdf",
        bytes: pdfV1,
        idempotencyKey: "super-v1-0000000001",
      })
      await drainWorkerJobs(container)

      await uploadPdfViaHttp({
        container,
        filename: "annual.pdf",
        bytes: pdfV2,
        idempotencyKey: "super-v2-0000000001",
      })
      await drainWorkerJobs(container)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      let v1ItemVersionId: Id<"itv">
      let v2ItemVersionId: Id<"itv">
      try {
        const rows = db
          .prepare("select id, item_id, status from item_version order by created_at asc, id asc")
          .all() as { id: Id<"itv">; item_id: Id<"itm">; status: string }[]
        expect(rows).toHaveLength(2)
        expect(rows[0].item_id).toBe(rows[1].item_id)
        expect(rows[0].status).toBe("superseded")
        expect(rows[1].status).toBe("live")
        v1ItemVersionId = rows[0].id
        v2ItemVersionId = rows[1].id
      } finally {
        db.close()
      }

      const principal = await container.localPrincipal.getLocalPrincipal()
      const itemsSvc = (container.services as { readonly items?: { resolveVersion(p: unknown, id: Id<"itv">): Promise<{ readonly itemVersionId: string; readonly supersededBy: string | null } | null> } }).items
      expect(itemsSvc).toBeDefined()
      const resolved = await itemsSvc?.resolveVersion(principal, v1ItemVersionId)
      expect(resolved).not.toBeNull()
      expect(resolved?.itemVersionId).toBe(v1ItemVersionId)
      expect(resolved?.supersededBy).toBe(v2ItemVersionId)
    } finally {
      await container.close()
    }
  })
})
