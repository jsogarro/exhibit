import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import BetterSqlite3 from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"

import { BudgetExhaustedError } from "../../../core/application/usage/caps"
import { compose, prepareCorpusDataRoot } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { drainSoakJobs, parseSoakTolerancePlan, runP4Soak, runP4SoakCli } from "../../../scripts/p4-soak"
import { VECTOR_CHART_BBOX, vectorChartPdf } from "../../fixtures/stage2/pdfs"
import { requirePoppler } from "../../helpers/require-poppler"
import { boxFor, createStage2Env } from "../stage2/helpers"
import {
  createFastDeterministicPdfProcessor,
  createFastDeterministicSandboxRunner,
  createSimpleStage1Transport,
  generateDistinctPagesPdf,
  makeStage1OkOutcome,
  sha256Hex,
} from "./helpers"

function writePlanFile(dir: string): string {
  const planPath = path.join(dir, "P4-plan.md")
  writeFileSync(
    planPath,
    [
      "# P4 Ingest Soak Plan",
      "relTolerance: 0.10",
      "absTolerance: 2",
      "minAggregateRecall: 0.95",
    ].join("\n"),
    "utf8",
  )
  return planPath
}

function fetchInputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function makeStubOpenRouterFetch(seenAuthHeaders: string[]): typeof fetch {
  return (input, init) => {
    const url = fetchInputUrl(input)
    const headers = new Headers(init?.headers)
    seenAuthHeaders.push(headers.get("authorization") ?? "")
    if (url.endsWith("/embeddings")) {
      const rawBody = typeof init?.body === "string" ? init.body : "{}"
      const body = JSON.parse(rawBody) as { readonly input?: readonly string[] | string }
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? "")]
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model: "openai/text-embedding-3-small",
            data: inputs.map(() => ({ embedding: Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)) })),
            usage: { prompt_tokens: 10, cost: 0.0001 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
    }
    const detectionsJson = JSON.stringify({
      items: [
        {
          kind: "chart",
          title: "Stubbed OpenRouter Chart",
          title_printed: true,
          summary: "Synthetic chart from stubbed fetch",
          key_figures: ["2.5%"],
          box_2d: [100, 100, 450, 800],
        },
      ],
    })
    return Promise.resolve(
      new Response(
        JSON.stringify({
          model: "google/gemini-2.5-flash-lite",
          choices: [{ message: { role: "assistant", content: detectionsJson }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.001 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
  }
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

describe("ingest/p4-soak", () => {
  it("AC-100: the soak script reports per-document item counts against a reference, convergence after one crash per ingest and publish job type, sandbox_level and bytes per page and item, on a synthetic corpus", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-soak-"))
    dirs.push(tmp)

    const planPath = path.join(tmp, "P4-plan.md")
    writeFileSync(
      planPath,
      [
        "# P4 Ingest Soak Plan",
        "relTolerance: 0.10",
        "absTolerance: 2",
        "minAggregateRecall: 0.95",
      ].join("\n"),
      "utf8",
    )

    const parsedPlan = parseSoakTolerancePlan(readFileSync(planPath, "utf8"))
    expect(parsedPlan).toEqual({ relTolerance: 0.1, absTolerance: 2, minAggregateRecall: 0.95 })

    const doc1Pages = ["Soak Doc 1 Page 1", "Soak Doc 1 Page 2"]
    const doc2Pages = ["Soak Doc 2 Page 1", "Soak Doc 2 Page 2", "Soak Doc 2 Page 3"]
    const doc3Pages = ["Soak Doc 3 Page 1"]
    const pdf1 = generateDistinctPagesPdf(doc1Pages)
    const pdf2 = generateDistinctPagesPdf(doc2Pages)
    const pdf3 = generateDistinctPagesPdf(doc3Pages)

    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdf1), doc1Pages],
      [sha256Hex(pdf2), doc2Pages],
      [sha256Hex(pdf3), doc3Pages],
    ])

    let seq = 0
    const transport = createSimpleStage1Transport(() => {
      seq += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Soak Chart ${String(seq)}`,
          title_printed: true,
          summary: "Synthetic soak chart",
          key_figures: ["4.2%"],
          box_2d: [100, 100, 450, 800],
        },
      ])
    })

    const outPath = path.join(tmp, "soak-report.json")
    const report = await runP4Soak({
      dataRoot: path.join(tmp, "data"),
      planPath,
      outPath,
      documents: [
        { filename: "doc-1.pdf", bytes: pdf1, expectedItems: 2 },
        { filename: "doc-2.pdf", bytes: pdf2, expectedItems: 3 },
        { filename: "doc-3.pdf", bytes: pdf3, expectedItems: 1 },
      ],
      pdf: createFastDeterministicPdfProcessor(pageMap),
      gatewayTransport: transport,
    })

    expect(existsSync(outPath)).toBe(true)
    expect(report.passed).toBe(true)
    expect(report.tolerance).toEqual({ relTolerance: 0.1, absTolerance: 2, minAggregateRecall: 0.95 })
    expect(report.documents).toHaveLength(3)
    for (const doc of report.documents) {
      expect(doc.published).toBe(true)
      expect(doc.withinTolerance).toBe(true)
      expect(doc.actualItems).toBe(doc.expectedItems)
    }
    expect(report.aggregateRecall).toBeGreaterThanOrEqual(0.95)

    // Crash injected once per ingest and publish job type -> all must crash and converge
    for (const jobType of ["ingest.preflight", "ingest.extract_version", "ingest.publish_version"]) {
      expect(report.crashConvergence[jobType].crashed).toBe(true)
      expect(report.crashConvergence[jobType].converged).toBe(true)
    }

    expect(["full", "limited"]).toContain(report.sandboxLevel)
    expect(report.bytesPerPage).toBeGreaterThan(0)
    expect(report.bytesPerItem).toBeGreaterThan(0)
  })

  it("passes env (including OPENROUTER_API_KEY) to loadConfig while preserving CS_DATA_ROOT and CS_INGEST_AUTO_APPROVE_USD overrides", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-env-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)
    const pages = ["Env Passthrough Page 1"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])
    const seenAuthHeaders: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = makeStubOpenRouterFetch(seenAuthHeaders)

    try {
      const ignoredDataRoot = path.join(tmp, "should-not-be-used")
      const report = await runP4Soak({
        dataRoot: path.join(tmp, "data"),
        planPath,
        outPath: path.join(tmp, "report.json"),
        documents: [{ filename: "env-doc.pdf", bytes: pdf, expectedItems: 1 }],
        pdf: createFastDeterministicPdfProcessor(pageMap),
        env: {
          OPENROUTER_API_KEY: "sk-or-test-key-0001",
          CS_DATA_ROOT: ignoredDataRoot,
          CS_INGEST_AUTO_APPROVE_USD: "0",
        },
      })

      expect(report.passed).toBe(true)
      expect(seenAuthHeaders.length).toBeGreaterThanOrEqual(1)
      for (const header of seenAuthHeaders) {
        expect(header).toBe("Bearer sk-or-test-key-0001")
      }
      expect(existsSync(ignoredDataRoot)).toBe(false)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it("CLI passes process.env through to OpenRouter transport without requiring a real key in programmatic calls", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-cli-env-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)
    const corpusDir = path.join(tmp, "corpus")
    mkdirSync(corpusDir, { recursive: true })
    const pages = ["CLI Env Page 1"]
    const pdf = generateDistinctPagesPdf(pages)
    writeFileSync(path.join(corpusDir, "doc-1.pdf"), pdf)
    const refPath = path.join(tmp, "ref.json")
    writeFileSync(refPath, JSON.stringify({ "doc-1.pdf": 1 }), "utf8")
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    const seenAuthHeaders: string[] = []
    const origFetch = globalThis.fetch
    const origApiKey = process.env.OPENROUTER_API_KEY
    globalThis.fetch = makeStubOpenRouterFetch(seenAuthHeaders)
    process.env.OPENROUTER_API_KEY = "sk-or-cli-env-key"

    const cliLogs: string[] = []
    const cliErrors: string[] = []
    try {
      const exitCode = await runP4SoakCli(
        [
          "--data-root", path.join(tmp, "data"),
          "--plan", planPath,
          "--corpus", corpusDir,
          "--reference", refPath,
          "--max-usd", "2",
          "--budget", "p4-cli-env",
          "--out", path.join(tmp, "out.json"),
        ],
        {
          pdf: createFastDeterministicPdfProcessor(pageMap),
          log: (line) => { cliLogs.push(line) },
          errorLog: (line) => { cliErrors.push(line) },
        },
      )

      expect(exitCode).toBe(0)
      expect(cliErrors).toEqual([])
      expect(cliLogs.length).toBeGreaterThan(0)
      expect(seenAuthHeaders.length).toBeGreaterThanOrEqual(1)
      for (const header of seenAuthHeaders) {
        expect(header).toBe("Bearer sk-or-cli-env-key")
      }
    } finally {
      globalThis.fetch = origFetch
      if (origApiKey === undefined) delete process.env.OPENROUTER_API_KEY
      else process.env.OPENROUTER_API_KEY = origApiKey
    }
  })

  it("enforces maxUsd as a hard runtime ceiling via workspace usage limits, makes no further paid calls once reached, and exits non-zero with a clear message", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-cap-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)

    const doc1Pages = ["Cap Doc 1 Page 1", "Cap Doc 1 Page 2"]
    const doc2Pages = ["Cap Doc 2 Page 1", "Cap Doc 2 Page 2", "Cap Doc 2 Page 3"]
    const pdf1 = generateDistinctPagesPdf(doc1Pages)
    const pdf2 = generateDistinctPagesPdf(doc2Pages)
    const pageMap = new Map<string, readonly string[]>([
      [sha256Hex(pdf1), doc1Pages],
      [sha256Hex(pdf2), doc2Pages],
    ])

    let stage1Calls = 0
    const transport = createSimpleStage1Transport(() => {
      stage1Calls += 1
      return makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: `Capped Chart ${String(stage1Calls)}`,
            title_printed: true,
            summary: "Synthetic capped chart",
            key_figures: ["1.0%"],
            box_2d: [100, 100, 450, 800],
          },
        ],
        { costUsd: 0.02 },
      )
    })

    const dataRoot = path.join(tmp, "data")
    await expect(
      runP4Soak({
        dataRoot,
        planPath,
        outPath: path.join(tmp, "report.json"),
        documents: [
          { filename: "doc-1.pdf", bytes: pdf1, expectedItems: 2 },
          { filename: "doc-2.pdf", bytes: pdf2, expectedItems: 3 },
        ],
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: transport,
        maxUsd: 0.05,
      }),
    ).rejects.toThrow(BudgetExhaustedError)

    expect(stage1Calls).toBe(2)

    const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
    try {
      const lim = db
        .prepare("select scope, period, limit_micros, mode from usage_limit limit 1")
        .get() as { scope: string; period: string; limit_micros: number; mode: string } | undefined
      expect(lim).toEqual({ scope: "workspace", period: "month", limit_micros: 50_000, mode: "block" })
      const spent = db
        .prepare("select coalesce(sum(cost_micros), 0) as s from usage_ledger")
        .get() as { s: number }
      expect(spent.s).toBeLessThanOrEqual(50_000)
    } finally {
      db.close()
    }

    // CLI path: preflight passes for 1 doc at --max-usd 0.50 (worst-case 0.25 * 2 = 0.50),
    // then runtime metering stops after 2 pages ($0.50) and exits non-zero with a clear message.
    const cliDir = path.join(tmp, "cli")
    const corpusDir = path.join(cliDir, "corpus")
    mkdirSync(corpusDir, { recursive: true })
    const fivePages = ["P1", "P2", "P3", "P4", "P5"]
    const fivePdf = generateDistinctPagesPdf(fivePages)
    writeFileSync(path.join(corpusDir, "five.pdf"), fivePdf)
    const cliPageMap = new Map<string, readonly string[]>([[sha256Hex(fivePdf), fivePages]])

    let cliStage1Calls = 0
    const cliTransport = createSimpleStage1Transport(() => {
      cliStage1Calls += 1
      return makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: `CLI Cap Chart ${String(cliStage1Calls)}`,
            title_printed: true,
            summary: "CLI capped chart",
            key_figures: ["2.0%"],
            box_2d: [100, 100, 450, 800],
          },
        ],
        { costUsd: 0.25 },
      )
    })

    const logs: string[] = []
    const errors: string[] = []
    const exitCode = await runP4SoakCli(
      [
        "--data-root", path.join(cliDir, "data"),
        "--plan", planPath,
        "--corpus", corpusDir,
        "--max-usd", "0.50",
        "--budget", "p4-cli-cap",
        "--out", path.join(cliDir, "out.json"),
      ],
      {
        env: {},
        pdf: createFastDeterministicPdfProcessor(cliPageMap),
        gatewayTransport: cliTransport,
        log: (line) => { logs.push(line) },
        errorLog: (line) => { errors.push(line) },
      },
    )

    expect(exitCode).toBe(1)
    expect(logs.length).toBeGreaterThan(0)
    expect(cliStage1Calls).toBe(2)
    expect(errors.join("\n")).toMatch(/spend cap|max-usd/i)
    expect(errors.join("\n")).toMatch(/0\.50/)
  })

  it("rejects with BudgetExhaustedError when maxUsd cap is hit during vector embedding after documents publish", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-embed-cap-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)

    const pages = ["Embed Cap Page 1"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])

    let embedCalls = 0
    const baseTransport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome(
        [
          {
            kind: "chart",
            title: "Embed Cap Chart",
            title_printed: true,
            summary: "Chart published right at cap",
            key_figures: ["9%"],
            box_2d: [100, 100, 450, 800],
          },
        ],
        { costUsd: 0.02 },
      ),
    )
    const countingTransport = {
      send: (req: Parameters<typeof baseTransport.send>[0], ctx: Parameters<typeof baseTransport.send>[1]) => {
        if (req.payload.kind === "embeddings") embedCalls += 1
        return baseTransport.send(req, ctx)
      },
    }

    await expect(
      runP4Soak({
        dataRoot: path.join(tmp, "data"),
        planPath,
        outPath: path.join(tmp, "report.json"),
        documents: [{ filename: "one.pdf", bytes: pdf, expectedItems: 1 }],
        pdf: createFastDeterministicPdfProcessor(pageMap),
        gatewayTransport: countingTransport,
        maxUsd: 0.02,
      }),
    ).rejects.toThrow(BudgetExhaustedError)

    expect(embedCalls).toBe(0)
  })

  it("drains more jobs than one jobs.list page and past 200 ticks, and reports a stall when a full pass makes no progress", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-drain-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)

    // 42 documents * ~5 jobs/doc = 210+ jobs (> 100 jobs.list page size and > 200 old step cap)
    const docCount = 42
    const pageMap = new Map<string, readonly string[]>()
    const documents = Array.from({ length: docCount }, (_, i) => {
      const pages = [`Drain Doc ${String(i + 1)} Page 1`]
      const pdf = generateDistinctPagesPdf(pages)
      pageMap.set(sha256Hex(pdf), pages)
      return { filename: `doc-${String(i + 1).padStart(2, "0")}.pdf`, bytes: pdf, expectedItems: 1 }
    })

    let seq = 0
    const transport = createSimpleStage1Transport(() => {
      seq += 1
      return makeStage1OkOutcome([
        {
          kind: "chart",
          title: `Drain Chart ${String(seq)}`,
          title_printed: true,
          summary: "Synthetic drain chart",
          key_figures: ["3.1%"],
          box_2d: [100, 100, 450, 800],
        },
      ])
    })

    const dataRoot = path.join(tmp, "data")
    const outPath = path.join(tmp, "drain-report.json")
    const report = await runP4Soak({
      dataRoot,
      planPath,
      outPath,
      documents,
      pdf: createFastDeterministicPdfProcessor(pageMap),
      sandbox: createFastDeterministicSandboxRunner(),
      gatewayTransport: transport,
    })

    expect(report.passed).toBe(true)
    expect(report.documents).toHaveLength(docCount)
    for (const doc of report.documents) {
      expect(doc.published).toBe(true)
      expect(doc.actualItems).toBe(1)
    }
    for (const jobType of ["ingest.preflight", "ingest.extract_version", "ingest.publish_version"]) {
      expect(report.crashConvergence[jobType].converged).toBe(true)
    }

    const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
    try {
      const totalJobs = (db.prepare("select count(*) as c from job").get() as { c: number }).c
      const unfinishedJobs = (
        db.prepare("select count(*) as c from job where state in ('queued', 'leased')").get() as { c: number }
      ).c
      expect(totalJobs).toBeGreaterThan(200)
      expect(unfinishedJobs).toBe(0)
    } finally {
      db.close()
    }

    // Stall guard: a queued job whose type has no registered handler makes no progress and must stop and report
    const stallRoot = path.join(tmp, "stall-data")
    let nowMs = Date.parse("2026-12-24T12:00:00.000Z")
    const clock = { now: () => new Date(nowMs) }
    await prepareCorpusDataRoot(stallRoot, { clock })
    const container = compose(loadConfig({ CS_DATA_ROOT: stallRoot }).config, { clock, role: "worker" })
    try {
      const principal = await container.localPrincipal.getLocalPrincipal()
      const scope = { workspaceId: principal.workspaceId, actor: { kind: "system" as const, component: "test" }, requestId: "req-stall" }
      await container.jobs.enqueue(scope, {
        type: "soak.unhandled_job",
        idempotencyKey: "stall-job-1",
        payloadJson: "{}",
      })
      let advances = 0
      const drainRes = await drainSoakJobs({
        container,
        principal,
        advanceClock: (ms) => {
          advances += 1
          nowMs += ms
        },
        enforceCap: false,
      })
      expect(advances).toBe(1)
      expect(drainRes.stalledJobs).toHaveLength(1)
      expect(drainRes.stalledJobs[0].type).toBe("soak.unhandled_job")
      expect(drainRes.stalledJobs[0].state).toBe("queued")
    } finally {
      await container.close()
    }
  }, 60_000)

  it("auto-approves and publishes a document whose high estimate exceeds $20 even when it exceeds maxUsd, because --max-usd caps spend at runtime", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-high-est-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)

    // 250 pages * ~$0.0945 placeholder highUsd/page ≈ $23.62 (> $20 default ceiling and > the $16 maxUsd of the real soak)
    const pages = Array.from({ length: 250 }, (_, i) => `Large Report Page ${String(i + 1)}`)
    const largePdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(largePdf), pages]])

    let callIdx = 0
    const transport = createSimpleStage1Transport(() => {
      callIdx += 1
      if (callIdx === 1) {
        return makeStage1OkOutcome(
          [
            {
              kind: "chart",
              title: "Large Report Summary Chart",
              title_printed: true,
              summary: "Synthetic chart on page 1 of a 250-page report",
              key_figures: ["6.4%"],
              box_2d: [100, 100, 450, 800],
            },
          ],
          { costUsd: 0.0005 },
        )
      }
      return makeStage1OkOutcome([], { costUsd: 0.0001 })
    })

    const dataRoot = path.join(tmp, "data")
    const report = await runP4Soak({
      dataRoot,
      planPath,
      outPath: path.join(tmp, "high-est-report.json"),
      documents: [{ filename: "large-report-250p.pdf", bytes: largePdf, expectedItems: 1 }],
      pdf: createFastDeterministicPdfProcessor(pageMap),
      sandbox: createFastDeterministicSandboxRunner(),
      gatewayTransport: transport,
      env: {
        CS_INGEST_AUTO_APPROVE_USD: "5",
        CS_INGEST_MAX_USD_PER_DOCUMENT: "10",
      },
      maxUsd: 16,
    })

    const db = new BetterSqlite3(path.join(dataRoot, "catalog.db"), { readonly: true })
    try {
      const row = db
        .prepare("select state, estimate_json from inbox_item where filename = ?")
        .get("large-report-250p.pdf") as { state: string; estimate_json: string } | undefined
      expect(row).toBeDefined()
      const est = JSON.parse(row?.estimate_json ?? "{}") as { highUsd?: number }
      expect(est.highUsd).toBeGreaterThan(20)
      expect(row?.state).toBe("ready")
    } finally {
      db.close()
    }

    expect(report.passed).toBe(true)
    expect(report.documents).toHaveLength(1)
    expect(report.documents[0].published).toBe(true)
    expect(report.documents[0].actualItems).toBe(1)
  }, 60_000)

  it("uses an injected sandbox override when provided to runP4Soak", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-p4-sbx-"))
    dirs.push(tmp)
    const planPath = writePlanFile(tmp)
    const pages = ["Injected Sandbox Page 1"]
    const pdf = generateDistinctPagesPdf(pages)
    const pageMap = new Map<string, readonly string[]>([[sha256Hex(pdf), pages]])
    let probeCalls = 0
    let execCalls = 0
    const customSandbox = {
      probe: () => {
        probeCalls += 1
        return Promise.resolve("limited" as const)
      },
      exec: () => {
        execCalls += 1
        return Promise.resolve({ stdout: "", stderr: "", exitCode: 0, sandboxLevel: "limited" as const })
      },
      execBuffer: () =>
        Promise.resolve({ stdout: new Uint8Array(), stderr: "", exitCode: 0, sandboxLevel: "limited" as const }),
    }
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([
        {
          kind: "chart",
          title: "Sandbox Chart",
          title_printed: true,
          summary: "Summary",
          key_figures: ["1%"],
          box_2d: [100, 100, 450, 800],
        },
      ]),
    )

    const report = await runP4Soak({
      dataRoot: path.join(tmp, "data"),
      planPath,
      outPath: path.join(tmp, "out.json"),
      documents: [{ filename: "sbx.pdf", bytes: pdf, expectedItems: 1 }],
      pdf: createFastDeterministicPdfProcessor(pageMap),
      sandbox: customSandbox,
      gatewayTransport: transport,
    })

    expect(report.passed).toBe(true)
    expect(probeCalls).toBeGreaterThanOrEqual(1)
    expect(execCalls).toBeGreaterThanOrEqual(1)
  })

  it("AC-100@M6: the soak script reports bytes per observation on the synthetic corpus", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const env = await createStage2Env()
    ctx.onTestFinished(env.cleanup)
    const transport = createSimpleStage1Transport(() =>
      makeStage1OkOutcome([{ kind: "chart", title: "Soak vector chart", title_printed: true, summary: "s", key_figures: [], box_2d: boxFor(VECTOR_CHART_BBOX) }]),
    )

    const report = await runP4Soak({
      dataRoot: path.join(env.dir, "soak"),
      planPath: writePlanFile(env.dir),
      outPath: path.join(env.dir, "soak-report.json"),
      documents: [{ filename: "vector.pdf", bytes: vectorChartPdf(), expectedItems: 1 }],
      gatewayTransport: transport,
      env: { CS_CONFIG_DIR: env.configDir },
    })

    expect(report.passed).toBe(true)
    expect(report.observations).toBeGreaterThan(0)
    expect(report.bytesPerObservation).toBeGreaterThan(0)
    expect(JSON.parse(readFileSync(path.join(env.dir, "soak-report.json"), "utf8"))).toMatchObject({ bytesPerObservation: report.bytesPerObservation })
  })
})
