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
import { RASTER_CHART_BBOX, buildPdf, rasterChartPage } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { boxFor, composeStage2, createStage2Env, createStage2Transport, modelOutcome, queryDb } from "../stage2/helpers"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("ingest/budget-and-cancel", () => {
  it("AC-22: cancellation is honoured between pages", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-cancel-pages-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pageTexts = Array.from({ length: 10 }, (_, i) => `Cancel Test Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    let containerRef: ReturnType<typeof compose> | null = null
    let calls = 0
    const transport = createSimpleStage1Transport(() => {
      calls += 1
      if (calls === 3 && containerRef) {
        // Request cancellation of the running extract job right after page 3
        const db = new BetterSqlite3(path.join(dir, "catalog.db"))
        try {
          db.prepare(
            "update job set cancel_requested_at = ? where type = 'ingest.extract_version' and state in ('queued', 'leased')",
          ).run(clock.now().toISOString())
        } finally {
          db.close()
        }
      }
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Chart ${String(calls)}`,
          title_printed: true,
          summary: "Summary",
          key_figures: ["1%"],
          box_2d: [100, 100, 400, 700],
        },
      ])
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })
    containerRef = container

    try {
      await uploadPdfViaHttp({
        container,
        filename: "ten-pages.pdf",
        bytes: pdf,
        idempotencyKey: "cancel-10p-00000001",
      })
      await drainWorkerJobs(container)
      // Must stop after page 3; page 4 must NEVER be called
      expect(calls).toBe(3)
    } finally {
      await container.close()
    }
  })

  it("AC-22: a budget stop keeps partial results in staging and moves the version to needs_review with a re-approve action", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-budget-stop-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pageTexts = Array.from({ length: 5 }, (_, i) => `Budget Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    // Each call costs $0.02 (20,000 micros), while our tight budget allows only 2 calls (~40,000 micros)
    let calls = 0
    const transport = createSimpleStage1Transport(() => {
      calls += 1
      return makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: `Budget Chart ${String(calls)}`,
            title_printed: true,
            summary: "Budget chart summary",
            key_figures: ["3%"],
            box_2d: [100, 100, 400, 700],
          },
        ],
        { costUsd: 0.02 },
      )
    })

    // Set pricing low so initial auto-approved budget is small enough to be exceeded mid-doc
    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
      getPrices: () => ({
        stage1PerPageMicros: 6_000,
        stage1FallbackHopsMicros: [],
        stage2MedianPerItemMicros: 0,
        stage2FallbackHopsMicros: [],
      }),
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "budget.pdf",
        bytes: pdf,
        idempotencyKey: "budget-stop-0000001",
      })
      await drainWorkerJobs(container)

      // Budget = 1.25 * (5 * 6000) = 37,500 micros; each call reserves 20,000 micros (rule costCeilingUsd=0.02),
      // so only 1 call can be reserved before the 2nd exceeds 37,500 micros!
      expect(calls).toBeGreaterThanOrEqual(1)
      expect(calls).toBeLessThan(5)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const dv = db
          .prepare("select id, state, publish_blockers_json from document_version limit 1")
          .get() as { id: Id<"dv">; state: string; publish_blockers_json: string | null }
        expect(dv.state).toBe("staged")
        expect(dv.publish_blockers_json).toContain("budget_exceeded")

        const stagedPages = db
          .prepare("select count(*) as c from page where document_version_id = ? and status = 'ok'")
          .get(dv.id) as { c: number }
        expect(stagedPages.c).toBe(calls)

        const principal = await container.localPrincipal.getLocalPrincipal()
        const displayState = await container.publish.getDisplayState(
          { workspaceId: principal.workspaceId, actor: { kind: "user", userId: principal.userId }, requestId: "req-ds" },
          dv.id,
        )
        expect(displayState).toBe("needs_review")
      } finally {
        db.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-22: re-approval sets a new budget and resumes from the staged pages", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-budget-resume-"))
    dirs.push(dir)
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") }
    await prepareDataRoot(dir, { clock })

    const pageTexts = Array.from({ length: 5 }, (_, i) => `Resume Page ${String(i + 1)}`)
    const pdf = generateDistinctPagesPdf(pageTexts)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pageTexts]])

    let calls = 0
    const transport = createSimpleStage1Transport(() => {
      calls += 1
      return makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: `Resume Chart ${String(calls)}`,
            title_printed: true,
            summary: "Resume summary",
            key_figures: ["7%"],
            box_2d: [100, 100, 400, 700],
          },
        ],
        { costUsd: 0.02 },
      )
    })

    const container = compose(loadConfig({ CS_DATA_ROOT: dir }).config, {
      clock,
      role: "worker",
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
      getPrices: () => ({
        stage1PerPageMicros: 6_000,
        stage1FallbackHopsMicros: [],
        stage2MedianPerItemMicros: 0,
        stage2FallbackHopsMicros: [],
      }),
    })

    try {
      await uploadPdfViaHttp({
        container,
        filename: "resume.pdf",
        bytes: pdf,
        idempotencyKey: "budget-resume-00001",
      })
      await drainWorkerJobs(container)
      const callsBeforeResume = calls
      expect(callsBeforeResume).toBeGreaterThanOrEqual(1)
      expect(callsBeforeResume).toBeLessThan(5)

      const db = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      let docId: Id<"doc">
      let dvId: Id<"dv">
      try {
        const row = db
          .prepare("select document_id, id from document_version limit 1")
          .get() as { document_id: Id<"doc">; id: Id<"dv"> }
        docId = row.document_id
        dvId = row.id
      } finally {
        db.close()
      }

      const principal = await container.localPrincipal.getLocalPrincipal()
      const versionsSvc = (container.services as {
        readonly versions?: {
          reapprove(
            p: unknown,
            input: { readonly documentId: Id<"doc">; readonly versionId: Id<"dv">; readonly budgetMicros: number },
            ctx: { readonly requestId: string },
          ): Promise<{ readonly jobId: Id<"job">; readonly budgetMicros: number }>
        }
      }).versions
      expect(versionsSvc).toBeDefined()
      await versionsSvc?.reapprove(
        principal,
        { documentId: docId, versionId: dvId, budgetMicros: 500_000 },
        { requestId: "req-reapprove" },
      )

      await drainWorkerJobs(container)

      // Total calls across initial run + resume MUST equal exactly 5 (remaining pages only!)
      expect(calls).toBe(5)

      const dbAfter = new BetterSqlite3(path.join(dir, "catalog.db"), { readonly: true })
      try {
        const dvAfter = dbAfter
          .prepare("select state, budget_micros from document_version where id = ?")
          .get(dvId) as { state: string; budget_micros: number }
        expect(dvAfter.state).toBe("published")
        expect(dvAfter.budget_micros).toBe(500_000)
      } finally {
        dbAfter.close()
      }
    } finally {
      await container.close()
    }
  })

  it("AC-22: a budget stop during stage 2 keeps the stage-1 pages and finished stage-2 items in staging, and re-approval resumes only the remaining stage-2 items", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    ctx.onTestFinished(env.cleanup)
    const lineArgs = { title: "Raster", xAxis: { label: "Year" }, yAxis: { label: "Index" }, series: [{ name: "Delta", x: [2021, 2022], y: [1, 2] }] }
    // Budget 1.25 × 3 pages × 20,000 = 75,000 micros. Stage 1 spends 3,000; the first item spends 30,000 + 20,000,
    // leaving 22,000, below the 30,000 the next item's extract.chart.series call reserves.
    const { transport, calls } = createStage2Transport({
      stage1: () => [{ kind: "chart", title: "Chart", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(RASTER_CHART_BBOX) }],
      stage1CostUsd: 0.001,
      byTask: {
        "extract.chart.series": () => modelOutcome({ calls: [{ name: "plot_line", arguments: lineArgs }] }, { costUsd: 0.03 }),
        "extract.check.second": () => modelOutcome({ shape: "line", seriesCount: 1, yMin: 1, yMax: 2 }, { costUsd: 0.02 }),
      },
    })
    const container = composeStage2(env, {
      gatewayTransport: transport,
      getPrices: () => ({ stage1PerPageMicros: 20_000, stage1FallbackHopsMicros: [], stage2MedianPerItemMicros: 0, stage2FallbackHopsMicros: [] }),
    })
    const methods = () => queryDb<{ method: string }>(env, "select extraction_method as method from item_version order by page_no").map((r) => r.method)
    try {
      await uploadPdfViaHttp({ container, filename: "three.pdf", bytes: buildPdf([rasterChartPage("A"), rasterChartPage("B"), rasterChartPage("C")]), idempotencyKey: "budget-stage2-00001" })
      await drainWorkerJobs(container)

      const [dv] = queryDb<{ id: Id<"dv">; document_id: Id<"doc">; state: string; publish_blockers_json: string | null }>(env, "select id, document_id, state, publish_blockers_json from document_version")
      expect(dv.state).toBe("staged")
      expect(dv.publish_blockers_json).toContain("budget_exceeded")
      expect(queryDb(env, "select 1 from job where type = 'ingest.publish_version'")).toEqual([])
      expect(queryDb<{ status: string }>(env, "select status from page order by page_no").map((p) => p.status)).toEqual(["ok", "ok", "ok"])
      expect(methods()).toEqual(["path-i", "stage1-vlm", "stage1-vlm"])
      expect(calls.map((c) => c.task)).toEqual([...Array<string>(3).fill("extract.page.detect"), "extract.chart.series", "extract.check.second"])

      const principal = await container.localPrincipal.getLocalPrincipal()
      const versions = (container.services as { readonly versions: { reapprove(p: unknown, i: { documentId: Id<"doc">; versionId: Id<"dv">; budgetMicros: number }, c: { requestId: string }): Promise<unknown> } }).versions
      await versions.reapprove(principal, { documentId: dv.document_id, versionId: dv.id, budgetMicros: 500_000 }, { requestId: "req-stage2-reapprove" })
      await drainWorkerJobs(container)

      expect(calls.slice(5).map((c) => c.task)).toEqual(["extract.chart.series", "extract.check.second", "extract.chart.series", "extract.check.second"])
      expect(queryDb<{ state: string }>(env, "select state from document_version")[0].state).toBe("published")
      expect(methods()).toEqual(["path-i", "path-i", "path-i"])
    } finally {
      await container.close()
    }
  })
})
