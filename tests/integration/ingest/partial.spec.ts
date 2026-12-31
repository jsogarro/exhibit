import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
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

const MALFORMED_RECORDING = JSON.parse(
  readFileSync(
    path.resolve(process.cwd(), "tests/fixtures/recordings/stage1/malformed-plus-valid.json"),
    "utf8",
  ),
) as { readonly items: readonly Record<string, unknown>[] }

const CLEAN_RECORDING = JSON.parse(
  readFileSync(
    path.resolve(process.cwd(), "tests/fixtures/recordings/stage1/chart-and-table.json"),
    "utf8",
  ),
) as { readonly items: readonly Record<string, unknown>[] }

describe("ingest/partial", () => {
  it("AC-34: a page with one valid and one malformed detection is stored partial with a warning naming the item ordinal", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-partial-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdf = generateDistinctPagesPdf(["Partial Page One"])
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), ["Partial Page One"]]])
    const transport = createSimpleStage1Transport(() => makeStage1OkOutcome(MALFORMED_RECORDING.items))

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "partial.pdf",
        bytes: pdf,
        idempotencyKey: "ac34-partial-000001",
      })
      await drainWorkerJobs(container)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const pageRow = db
          .prepare("select status, items_dropped, warnings_json from page where page_no = 1")
          .get() as { status: string; items_dropped: number; warnings_json: string | null }
        expect(pageRow.status).toBe("partial")
        expect(pageRow.items_dropped).toBe(1)
        const warnings = JSON.parse(pageRow.warnings_json ?? "[]") as {
          readonly ordinal?: number
          readonly message: string
        }[]
        expect(warnings.length).toBeGreaterThanOrEqual(1)
        expect(warnings[0].ordinal).toBe(1)
        expect(warnings[0].message).toContain("1")

        const itemCount = db.prepare("select count(*) as c from item_version").get() as { c: number }
        expect(itemCount.c).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-34: a targeted retry re-extracts only that page with the cache bypassed and the page becomes ok", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-partial-retry-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pageTexts = ["Clean Page 1", "Malformed Page 2", "Clean Page 3"]
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    let callNum = 0
    const transport = createSimpleStage1Transport(() => {
      callNum += 1
      // First pass: page 2 (call 2) returns malformed-plus-valid; retry pass (call 4) returns clean
      if (callNum === 2) {
        return makeStage1OkOutcome(MALFORMED_RECORDING.items)
      }
      return makeStage1OkOutcome(CLEAN_RECORDING.items)
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "three-pages.pdf",
        bytes: pdf,
        idempotencyKey: "ac34-retry-00000001",
      })
      await drainWorkerJobs(container)
      expect(callNum).toBe(3)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      let docId: Id<"doc">
      let dvId: Id<"dv">
      try {
        const dv = db.prepare("select id, document_id from document_version limit 1").get() as {
          id: Id<"dv">
          document_id: Id<"doc">
        }
        docId = dv.document_id
        dvId = dv.id
        const p2 = db.prepare("select status from page where document_version_id = ? and page_no = 2").get(dvId) as {
          status: string
        }
        expect(p2.status).toBe("partial")
      } finally {
        db.close()
      }

      const principal = await container.localPrincipal.getLocalPrincipal()
      const versionsSvc = (container.services as {
        readonly versions?: {
          retry(
            p: unknown,
            input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly pages?: readonly number[] },
            ctx: { readonly requestId: string },
          ): Promise<{ readonly jobId: Id<"job"> }>
        }
      }).versions
      expect(versionsSvc).toBeDefined()
      await versionsSvc?.retry(principal, { documentId: docId, versionId: dvId, pages: [2] }, { requestId: "req-retry-p2" })
      await drainWorkerJobs(container)

      // Exactly ONE gateway call for the targeted retry of page 2!
      expect(callNum).toBe(4)

      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const p2After = dbAfter
          .prepare("select status, items_dropped from page where document_version_id = ? and page_no = 2")
          .get(dvId) as { status: string; items_dropped: number }
        expect(p2After.status).toBe("ok")
        expect(p2After.items_dropped).toBe(0)
      } finally {
        dbAfter.close()
      }
    } finally {
      await container.close()
    }
  })
})
