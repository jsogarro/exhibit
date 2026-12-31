import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import {
  createFastDeterministicPdfProcessor,
  createFastDeterministicSandboxRunner,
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

describe("ingest/reuse", () => {
  it("AC-35: re-ingesting a 100-page PDF with one changed page calls the extractor once", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-reuse-change-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const basePages = Array.from({ length: 100 }, (_, i) => `Report Page Content ${String(i + 1)}`)
    const editedPages = [...basePages]
    editedPages[49] = "Report Page Content 50 REVISED FIGURE 9.9%"

    const pdf1 = generateDistinctPagesPdf(basePages)
    const pdf2 = generateDistinctPagesPdf(editedPages)
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdf1), basePages],
      [sha256Hex(pdf2), editedPages],
    ])

    let extractorCalls = 0
    const transport = createSimpleStage1Transport(() => {
      extractorCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Chart Call ${String(extractorCalls)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["1.0%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20" }).config, {
      clock,
      role: "worker",
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "hundred.pdf",
        bytes: pdf1,
        idempotencyKey: "ac35-edit-v1-000001",
      })
      await drainWorkerJobs(container)
      expect(extractorCalls).toBe(100)

      extractorCalls = 0
      await uploadPdfViaHttp({
        container,
        filename: "hundred.pdf",
        bytes: pdf2,
        idempotencyKey: "ac35-edit-v2-000001",
      })
      await drainWorkerJobs(container)
      // Only the 1 changed page calls the extractor; the other 99 are reused by render_sha256!
      expect(extractorCalls).toBe(1)
    } finally {
      await container.close()
    }
  }, 60_000)

  it("AC-35: inserting a page at the front calls it once", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-reuse-insert-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const basePages = Array.from({ length: 100 }, (_, i) => `Shifted Page Content ${String(i + 1)}`)
    const shiftedPages = ["BRAND NEW FRONT COVER PAGE", ...basePages]

    const pdf1 = generateDistinctPagesPdf(basePages)
    const pdf2 = generateDistinctPagesPdf(shiftedPages)
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdf1), basePages],
      [sha256Hex(pdf2), shiftedPages],
    ])

    let extractorCalls = 0
    const transport = createSimpleStage1Transport(() => {
      extractorCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Inserted Chart ${String(extractorCalls)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["2.0%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir, CS_INGEST_AUTO_APPROVE_USD: "20" }).config, {
      clock,
      role: "worker",
      sandbox: createFastDeterministicSandboxRunner(),
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "shifted.pdf",
        bytes: pdf1,
        idempotencyKey: "ac35-ins-v1-0000001",
      })
      await drainWorkerJobs(container)
      expect(extractorCalls).toBe(100)

      extractorCalls = 0
      await uploadPdfViaHttp({
        container,
        filename: "shifted.pdf",
        bytes: pdf2,
        idempotencyKey: "ac35-ins-v2-0000001",
      })
      await drainWorkerJobs(container)
      // Inserting a front page shifts all 100 pages by +1, yet render_sha256 reuse means only 1 call!
      expect(extractorCalls).toBe(1)
    } finally {
      await container.close()
    }
  }, 60_000)
})
