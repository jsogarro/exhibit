import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { nodeHasher } from "../../../core/adapters/hash"
import { computeExtractorFingerprint } from "../../../core/application/extraction-cache"
import { DEFAULT_RENDERER_VERSION } from "../../../core/application/extraction-cache/stage1-model"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { RENDER_DPI } from "../../../core/domain/extraction/stage1/prompt"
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

const PRE_W09G_PROMPT_SHA = "52352516cc21ed1fd23b3ca0986c7848fd54de1959b019970db83be985f372b1"
const PRE_W09G_SCHEMA_SHA = "8521a73a971577e308b760eddd9189b7de18a2239df472dece808bde11c7083d"
const PRE_W09H_PROMPT_SHA = "95938890f6eeff6ae3f81a29d1fe877a63a1531e39358eac54c97296ce2c400d"
const W09G_SCHEMA_SHA = "d96684a785074ebf2855f20a961248316f5428da89af97e396937a899f0a09c7"

describe("ingest/stage1-panels-callouts", () => {
  it("persists panel_label and parent_figure_title to item_version while dropping structureless headline-number callouts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w09g-panels-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-26T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = generateDistinctPagesPdf(["FIGURE B4.1.4 Inflation in 2008-10 and 2020-21"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfBytes), ["FIGURE B4.1.4 Inflation in 2008-10 and 2020-21"]],
    ])
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Headline CPI inflation",
          title_printed: true,
          panel_label: "A",
          parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
          axis_labels: ["Percent"],
          time_range: "2008-2021",
          key_figures: ["4.2%", "6.1%"],
          summary: "Panel A tracks headline CPI inflation across both episodes.",
          box_2d: [120, 80, 460, 480],
        },
        {
          kind: "chart",
          title: "Core CPI inflation",
          title_printed: true,
          panel_label: "B",
          parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
          axis_labels: ["Percent"],
          time_range: "2008-2021",
          key_figures: ["2.8%", "4.0%"],
          summary: "Panel B tracks core CPI inflation across both episodes.",
          box_2d: [120, 520, 460, 920],
        },
        {
          kind: "chart",
          title: "$101B sent and received through 342M Zelle transfers in 2023",
          title_printed: true,
          summary: "Headline callout highlighting Zelle transfer volume.",
          box_2d: [600, 100, 720, 450],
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
      const up = await uploadPdfViaHttp({
        container,
        filename: "gep-panels.pdf",
        bytes: pdfBytes,
        idempotencyKey: "w09g-panels-000001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const rows = db
          .prepare(
            "select ordinal, kind, title, panel_label, parent_figure_title from item_version where status = 'live' order by ordinal asc",
          )
          .all() as {
          ordinal: number
          kind: string
          title: string
          panel_label: string | null
          parent_figure_title: string | null
        }[]
        expect(rows).toEqual([
          {
            ordinal: 0,
            kind: "chart",
            title: "Headline CPI inflation",
            panel_label: "A",
            parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
          },
          {
            ordinal: 1,
            kind: "chart",
            title: "Core CPI inflation",
            panel_label: "B",
            parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
          },
        ])
        const pageRow = db.prepare("select items_dropped from page where page_no = 1").get() as {
          items_dropped: number
        }
        expect(pageRow.items_dropped).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-82: preserves item_id across reordered multi-panel detections on re-ingest even when panels share titles", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w09g-reorder-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-26T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfV1 = generateDistinctPagesPdf(["Draft v1 - FIGURE B4.1.4"])
    const pdfV2 = generateDistinctPagesPdf(["Final v2 - FIGURE B4.1.4"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfV1), ["Draft v1 - FIGURE B4.1.4"]],
      [sha256Hex(pdfV2), ["Final v2 - FIGURE B4.1.4"]],
    ])

    const panelA = {
      kind: "chart",
      title: "Inflation rate",
      title_printed: true,
      panel_label: "A",
      parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
      axis_labels: ["Percent"],
      key_figures: ["4.2%", "5.1%"],
      summary: "Inflation rate trajectory.",
      box_2d: [120, 80, 460, 480],
    }
    const panelB = {
      kind: "chart",
      title: "Inflation rate",
      title_printed: true,
      panel_label: "B",
      parent_figure_title: "FIGURE B4.1.4 Inflation in 2008-10 and 2020-21",
      axis_labels: ["Percent"],
      key_figures: ["4.2%", "5.1%"],
      summary: "Inflation rate trajectory.",
      box_2d: [120, 520, 460, 920],
    }

    let callNo = 0
    const transport = createSimpleStage1Transport(() => {
      callNo += 1
      return makeStage1OkOutcome(callNo === 1 ? [panelA, panelB] : [panelB, panelA])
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
        filename: "gep-reorder.pdf",
        bytes: pdfV1,
        idempotencyKey: "w09g-reorder-v1-0001",
      })
      await drainWorkerJobs(container)

      await uploadPdfViaHttp({
        container,
        filename: "gep-reorder.pdf",
        bytes: pdfV2,
        idempotencyKey: "w09g-reorder-v2-0001",
      })
      await drainWorkerJobs(container)
      expect(callNo).toBe(2)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const rows = db
          .prepare(
            "select item_id, panel_label, ordinal, status from item_version order by status asc, ordinal asc",
          )
          .all() as { item_id: string; panel_label: string | null; ordinal: number; status: string }[]
        const liveByPanel = new Map(
          rows.filter((r) => r.status === "live").map((r) => [r.panel_label, r]),
        )
        const supersededByPanel = new Map(
          rows.filter((r) => r.status === "superseded").map((r) => [r.panel_label, r]),
        )
        expect(liveByPanel.get("B")?.ordinal).toBe(0)
        expect(liveByPanel.get("A")?.ordinal).toBe(1)
        expect(liveByPanel.get("A")?.item_id).toBe(supersededByPanel.get("A")?.item_id)
        expect(liveByPanel.get("B")?.item_id).toBe(supersededByPanel.get("B")?.item_id)
        expect(liveByPanel.get("A")?.item_id).not.toBe(liveByPanel.get("B")?.item_id)
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("invalidates extraction_artifact cache entries keyed on the pre-w09g prompt and schema hashes", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w09g-cache-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-26T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = generateDistinctPagesPdf(["Cached page content"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfBytes), ["Cached page content"]],
    ])
    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Fresh Extraction After Prompt Update",
          title_printed: true,
          axis_labels: ["Percent"],
          summary: "Fresh chart after prompt hash changed.",
          box_2d: [100, 100, 500, 800],
        },
      ])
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
        filename: "cache-v1.pdf",
        bytes: pdfBytes,
        idempotencyKey: "w09g-cache-v1-0001",
      })
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(1)

      const decision = container.gateway.route({
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        task: "extract.page.detect",
        inputs: {
          imageCount: 1,
          approxInputTokens: 1_500,
          approxOutputTokens: 500,
          requiredCapabilities: ["vision", "json_schema"],
        },
        constraints: { privacy: "no_train", maxCostUsd: 1 },
      })
      const staleFingerprint = computeExtractorFingerprint(
        {
          task: "extract.page.detect",
          rowVersion: decision.rowVersion,
          model: decision.model,
          promptSha: PRE_W09G_PROMPT_SHA,
          schemaSha: PRE_W09G_SCHEMA_SHA,
          rendererVersion: DEFAULT_RENDERER_VERSION,
          dpi: RENDER_DPI,
        },
        nodeHasher,
      )
      const db = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        const current = db.prepare("select extractor_fingerprint from extraction_artifact limit 1").get() as {
          extractor_fingerprint: string
        }
        expect(current.extractor_fingerprint).not.toBe(staleFingerprint)
        db.prepare("update extraction_artifact set extractor_fingerprint = ?").run(staleFingerprint)
      } finally {
        db.close()
      }

      const pdfCopy = generateDistinctPagesPdf(["Cached page content"])
      // Distinct PDF bytes avoid pdf_sha256 upload dedup while keeping the same page text and render_sha256.
      const pdfWithComment = new Uint8Array(Buffer.concat([Buffer.from(pdfCopy), Buffer.from("\n%copy\n")]))
      pageMap.set(sha256Hex(pdfWithComment), ["Cached page content"])
      await uploadPdfViaHttp({
        container,
        filename: "cache-v2.pdf",
        bytes: pdfWithComment,
        idempotencyKey: "w09g-cache-v2-0001",
      })
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(2)
    } finally {
      await container.close()
    }
  })

  it("w09h: drops nested sub-tables and widened text callouts during ingest and invalidates pre-w09h cache entries", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-w09h-filter-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-26T14:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pdfBytes = generateDistinctPagesPdf(["Selected metrics and highlights"])
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdfBytes), ["Selected metrics and highlights"]],
    ])
    let gatewayCalls = 0
    const transport = createSimpleStage1Transport(() => {
      gatewayCalls += 1
      return makeStage1OkOutcome([
        {
          kind: "table",
          title: "Selected metrics (left)",
          title_printed: true,
          column_headers: ["2023", "2022"],
          summary: "Left-hand selected metrics grid.",
          box_2d: [73, 53, 357, 483],
        },
        {
          kind: "table",
          title: "Selected metrics (right)",
          title_printed: true,
          column_headers: ["2023", "2022"],
          summary: "Right-hand selected metrics grid.",
          box_2d: [73, 518, 510, 947],
        },
        {
          kind: "table",
          title: "Allowance for loan losses",
          title_printed: true,
          column_headers: ["2023", "2022"],
          summary: "Nested row-group inside right-hand table.",
          box_2d: [413, 518, 474, 947],
        },
        {
          kind: "chart",
          title: "Credit extended by the Bank Term Funding Program stabilized at around $110 billion",
          title_printed: true,
          axis_labels: ["Billions of dollars", "Weekly"],
          series_names: ["BTFP"],
          time_range: "2023",
          key_figures: ["$110 billion"],
          summary: "Line chart of weekly BTFP credit extended.",
          box_2d: [550, 80, 820, 480],
        },
        {
          kind: "chart",
          title: "client satisfaction in 2023",
          title_printed: true,
          key_figures: ["94%"],
          summary: "Single-figure callout tile.",
          box_2d: [550, 520, 630, 720],
        },
        {
          kind: "chart",
          title: "Erica®—Our AI-driven, voice-enabled virtual assistant",
          title_printed: true,
          key_figures: [
            "18.5M active Erica users at year-end 2023",
            "673M Erica interactions in 2023",
          ],
          summary: "Product callout list of headline stats.",
          box_2d: [650, 520, 760, 900],
        },
        {
          kind: "chart",
          title: "Since 2015, representation of people of color in our top three management levels has increased 80%.",
          title_printed: true,
          summary: "Prose percentage callout.",
          box_2d: [780, 520, 850, 900],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    try {
      const up = await uploadPdfViaHttp({
        container,
        filename: "bank-tables-callouts.pdf",
        bytes: pdfBytes,
        idempotencyKey: "w09h-filter-v1-0001",
      })
      expect(up.status).toBe(202)
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(1)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"))
      try {
        const rows = db
          .prepare("select kind, title from item_version where status = 'live' order by ordinal asc")
          .all() as { kind: string; title: string }[]
        expect(rows).toEqual([
          { kind: "table", title: "Selected metrics (left)" },
          { kind: "table", title: "Selected metrics (right)" },
          {
            kind: "chart",
            title: "Credit extended by the Bank Term Funding Program stabilized at around $110 billion",
          },
        ])
        const pageRow = db.prepare("select items_dropped from page where page_no = 1").get() as {
          items_dropped: number
        }
        expect(pageRow.items_dropped).toBe(4)

        const decision = container.gateway.route({
          workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          task: "extract.page.detect",
          inputs: {
            imageCount: 1,
            approxInputTokens: 1_500,
            approxOutputTokens: 500,
            requiredCapabilities: ["vision", "json_schema"],
          },
          constraints: { privacy: "no_train", maxCostUsd: 1 },
        })
        const preW09hFingerprint = computeExtractorFingerprint(
          {
            task: "extract.page.detect",
            rowVersion: decision.rowVersion,
            model: decision.model,
            promptSha: PRE_W09H_PROMPT_SHA,
            schemaSha: W09G_SCHEMA_SHA,
            rendererVersion: DEFAULT_RENDERER_VERSION,
            dpi: RENDER_DPI,
          },
          nodeHasher,
        )
        const current = db.prepare("select extractor_fingerprint from extraction_artifact limit 1").get() as {
          extractor_fingerprint: string
        }
        expect(current.extractor_fingerprint).not.toBe(preW09hFingerprint)
        db.prepare("update extraction_artifact set extractor_fingerprint = ?").run(preW09hFingerprint)
      } finally {
        db.close()
      }

      const pdfCopy = new Uint8Array(
        Buffer.concat([Buffer.from(generateDistinctPagesPdf(["Selected metrics and highlights"])), Buffer.from("\n%copy\n")]),
      )
      pageMap.set(sha256Hex(pdfCopy), ["Selected metrics and highlights"])
      await uploadPdfViaHttp({
        container,
        filename: "bank-tables-callouts-v2.pdf",
        bytes: pdfCopy,
        idempotencyKey: "w09h-filter-v2-0001",
      })
      await drainWorkerJobs(container)
      expect(gatewayCalls).toBe(2)
    } finally {
      await container.close()
    }
  })
})
