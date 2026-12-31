import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { nodeHasher } from "../../../core/adapters/hash"
import { computeTableVersion } from "../../../core/domain/ai/jcs"
import { TASKS } from "../../../core/domain/ai/tasks"
import { spawnGuarded } from "../../helpers/spawn"

function stageForTask(t: string) {
  if (t.startsWith("extract.")) return { stage: "extraction" }
  if (t.startsWith("answer.")) return { stage: "answer" }
  if (t.startsWith("dashboard.") || t === "report.compose") return { stage: "compose" }
  return { stage: "exempt", reason: "exempt in test" }
}

const FULL_STAGE_MAP = Object.fromEntries(TASKS.map((t) => [t, stageForTask(t)]))

const CATALOG = {
  date: "2026-12-24",
  models: [
    {
      id: "google/gemini-2.5-flash-lite",
      providers: ["Google"],
      capabilities: ["vision", "json_schema", "long_context"],
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "anthropic/claude-sonnet-4",
      providers: ["Anthropic"],
      capabilities: ["vision", "json_schema", "long_context"],
      contextLength: 200_000,
      zdr: true,
    },
  ],
}

const PRICES = {
  date: "2026-12-24",
  models: {
    "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "anthropic/claude-sonnet-4": { inputPerMTokUsd: 3, outputPerMTokUsd: 15 },
  },
}

function makeTempConfigRoot(opts: {
  readonly table: Record<string, unknown>
  readonly stageMap?: Record<string, unknown>
  readonly runs?: Readonly<Record<string, unknown>>
}): { readonly root: string; readonly configDir: string; readonly runsDir: string; readonly cleanup: () => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), "exhibit-loader-"))
  const configDir = path.join(root, "config")
  const runsDir = path.join(root, "eval/runs")
  mkdirSync(path.join(configDir, "routes"), { recursive: true })
  mkdirSync(path.join(configDir, "models"), { recursive: true })
  mkdirSync(runsDir, { recursive: true })
  writeFileSync(path.join(configDir, "stage-map.json"), JSON.stringify(opts.stageMap ?? FULL_STAGE_MAP, null, 2))
  writeFileSync(path.join(configDir, "models/catalog-2026-12-24.json"), JSON.stringify(CATALOG, null, 2))
  writeFileSync(path.join(configDir, "prices-2026-12-24.json"), JSON.stringify(PRICES, null, 2))
  writeFileSync(path.join(configDir, "routes/routes-2026-12-24.1.json"), JSON.stringify(opts.table, null, 2))
  for (const [runId, summary] of Object.entries(opts.runs ?? {})) {
    writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(summary, null, 2))
  }
  return { root, configDir, runsDir, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}

const VALID_UNGATED_ROW = {
  id: "detect-1",
  task: "extract.page.detect",
  when: { capabilities: ["vision"] },
  model: "google/gemini-2.5-flash-lite",
  fallbacks: [],
  provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
  params: { temperature: 0, maxOutputTokens: 2048 },
  costCeilingUsd: 0.01,
  validated: false,
}

describe("rule-table loader", () => {
  it("AC-59: rows with auto, unordered models or no provider.order are rejected", () => {
    const cases: readonly { readonly name: string; readonly row: Record<string, unknown> }[] = [
      { name: "auto model", row: { ...VALID_UNGATED_ROW, model: "openrouter/auto" } },
      { name: "bare auto", row: { ...VALID_UNGATED_ROW, model: "auto" } },
      { name: "auto fallback", row: { ...VALID_UNGATED_ROW, fallbacks: ["openrouter/auto"] } },
      { name: "unordered models array", row: { ...VALID_UNGATED_ROW, models: ["google/gemini-2.5-flash-lite"] } },
      {
        name: "missing provider.order",
        row: { ...VALID_UNGATED_ROW, provider: { allowFallbacks: false, dataCollection: "deny" } },
      },
      {
        name: "empty provider.order",
        row: { ...VALID_UNGATED_ROW, provider: { order: [], allowFallbacks: false, dataCollection: "deny" } },
      },
    ]

    for (const tc of cases) {
      const tmp = makeTempConfigRoot({
        table: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules: [tc.row] },
      })
      try {
        expect(() => loadRuleTableFromFs(tmp.configDir, tmp.runsDir), tc.name).toThrow()
      } finally {
        tmp.cleanup()
      }
    }
  })

  it("AC-59: a model id missing from the dated catalog snapshot fails", () => {
    const tmp = makeTempConfigRoot({
      table: {
        schemaVersion: "cs.routes/1",
        date: "2026-12-24",
        rules: [{ ...VALID_UNGATED_ROW, model: "unknown/nonexistent-model" }],
      },
    })
    try {
      expect(() => loadRuleTableFromFs(tmp.configDir, tmp.runsDir)).toThrow(/catalog/i)
    } finally {
      tmp.cleanup()
    }
  })

  it("AC-59: every row of a task without an eval gate carries validated: false; a task missing from the stage map fails the loader", () => {
    const noValidated = makeTempConfigRoot({
      table: {
        schemaVersion: "cs.routes/1",
        date: "2026-12-24",
        rules: [{ ...VALID_UNGATED_ROW, validated: undefined }],
      },
    })
    try {
      expect(() => loadRuleTableFromFs(noValidated.configDir, noValidated.runsDir)).toThrow(/validated/i)
    } finally {
      noValidated.cleanup()
    }

    const incompleteStageMap = { ...FULL_STAGE_MAP }
    delete (incompleteStageMap as Record<string, unknown>)["extract.page.detect"]
    const missingStage = makeTempConfigRoot({
      table: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules: [VALID_UNGATED_ROW] },
      stageMap: incompleteStageMap,
    })
    try {
      expect(() => loadRuleTableFromFs(missingStage.configDir, missingStage.runsDir)).toThrow(/stage/i)
    } finally {
      missingStage.cleanup()
    }
  })

  it("AC-59: a candidate table loads only in the eval harness and chart-search start refuses it, as it refuses measure", () => {
    const cand = makeTempConfigRoot({
      table: { schemaVersion: "cs.routes/1", date: "2026-12-24", candidate: true, rules: [VALID_UNGATED_ROW] },
    })
    const meas = makeTempConfigRoot({
      table: { schemaVersion: "cs.routes/1", date: "2026-12-24", measure: true, rules: [VALID_UNGATED_ROW] },
    })
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "exhibit-start-refuse-"))
    try {
      // Loads in eval-harness mode
      expect(loadRuleTableFromFs(cand.configDir, cand.runsDir, { mode: "eval-harness" }).candidate).toBe(true)
      expect(loadRuleTableFromFs(meas.configDir, meas.runsDir, { mode: "eval-harness" }).measure).toBe(true)

      // Refused in runtime mode
      expect(() => loadRuleTableFromFs(cand.configDir, cand.runsDir, { mode: "runtime" })).toThrow(/candidate/i)
      expect(() => loadRuleTableFromFs(meas.configDir, meas.runsDir, { mode: "runtime" })).toThrow(/measure/i)

      // chart-search start refuses candidate and measure tables
      const cliBin = path.resolve(process.cwd(), "bin/chart-search")
      const resCand = spawnGuarded(cliBin, ["start", "--role", "worker"], {
        cwd: process.cwd(),
        timeout: 10_000,
        env: { PATH: process.env.PATH, CS_DATA_ROOT: dataRoot, CS_CONFIG_DIR: cand.configDir },
      })
      expect(resCand.status).not.toBe(0)

      const resMeas = spawnGuarded(cliBin, ["start", "--role", "worker"], {
        cwd: process.cwd(),
        timeout: 10_000,
        env: { PATH: process.env.PATH, CS_DATA_ROOT: dataRoot, CS_CONFIG_DIR: meas.configDir },
      })
      expect(resMeas.status).not.toBe(0)
    } finally {
      cand.cleanup()
      meas.cleanup()
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })

  it("AC-59: a gated row is rejected without gate, with a forged run id, a non-pass result, a summary naming another model, provider, task, gate id or prompt sha, a summary failing its schema, or its own error_abs or calib count", () => {
    const promptSha = "a".repeat(64)
    const schemaSha = "b".repeat(64)
    const gatedRow = {
      id: "chart-1",
      task: "extract.chart.series",
      when: { capabilities: ["vision", "json_schema"] },
      model: "anthropic/claude-sonnet-4",
      fallbacks: [],
      provider: { order: ["Anthropic"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 4096 },
      costCeilingUsd: 0.05,
      promptSha256: promptSha,
      schemaSha256: schemaSha,
      gate: { id: "AC-97", run: "run-chart-ok", result: "pass" },
    }
    const tableVersion = computeTableVersion([gatedRow], nodeHasher)
    const validSummary = {
      schemaVersion: "cs.eval.run/1",
      runId: "run-chart-ok",
      gateId: "AC-97",
      task: "extract.chart.series",
      model: "anthropic/claude-sonnet-4",
      provider: "Anthropic",
      tableVersion,
      promptSha256: promptSha,
      schemaSha256: schemaSha,
      result: "pass",
      metrics: { mae: 0.02 },
      errorAbsByShape: { line: { errorAbs: 0.03, calibCount: 15 } },
      createdAt: "2026-12-24T00:00:00.000Z",
    }

    // Valid gated row loads cleanly and attaches errorAbsByShape from summary
    const okTmp = makeTempConfigRoot({
      table: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules: [gatedRow] },
      runs: { "run-chart-ok": validSummary },
    })
    try {
      const loaded = loadRuleTableFromFs(okTmp.configDir, okTmp.runsDir)
      expect(loaded.rules[0].errorAbsByShape?.line).toEqual({ errorAbs: 0.03, calibCount: 15 })
    } finally {
      okTmp.cleanup()
    }

    // Planted mismatches — every one must be rejected
    const planted: readonly {
      readonly name: string
      readonly row: Record<string, unknown>
      readonly runs: Readonly<Record<string, unknown>>
    }[] = [
      { name: "missing gate", row: { ...gatedRow, gate: undefined }, runs: { "run-chart-ok": validSummary } },
      { name: "forged run id", row: { ...gatedRow, gate: { id: "AC-97", run: "forged-run", result: "pass" } }, runs: {} },
      { name: "row gate result fail", row: { ...gatedRow, gate: { id: "AC-97", run: "run-chart-ok", result: "fail" } }, runs: { "run-chart-ok": validSummary } },
      { name: "summary result fail", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, result: "fail" } } },
      { name: "different model", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, model: "google/gemini-2.5-flash-lite" } } },
      { name: "different provider", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, provider: "Google" } } },
      { name: "different task", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, task: "extract.table.cells" } } },
      { name: "different gate id", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, gateId: "AC-98" } } },
      { name: "different prompt sha", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, promptSha256: "c".repeat(64) } } },
      { name: "different schema sha", row: gatedRow, runs: { "run-chart-ok": { ...validSummary, schemaSha256: "d".repeat(64) } } },
      { name: "summary fails schema", row: gatedRow, runs: { "run-chart-ok": { bad: true } } },
      { name: "row carries error_abs", row: { ...gatedRow, error_abs: 0.02 }, runs: { "run-chart-ok": validSummary } },
      { name: "row carries calibCount", row: { ...gatedRow, calibCount: 15 }, runs: { "run-chart-ok": validSummary } },
    ]

    for (const tc of planted) {
      const tmp = makeTempConfigRoot({
        table: { schemaVersion: "cs.routes/1", date: "2026-12-24", rules: [tc.row] },
        runs: tc.runs,
      })
      try {
        expect(() => loadRuleTableFromFs(tmp.configDir, tmp.runsDir), tc.name).toThrow()
      } finally {
        tmp.cleanup()
      }
    }
  })
})
