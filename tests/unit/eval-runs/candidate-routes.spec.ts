import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { loadRouteLookup, routeLookupFromTable } from "../../../eval/cli-runtime"
import { proxyNotices } from "../../../eval/run-support"

const CANDIDATE = path.resolve("eval/candidates/routes-p2-2026-12-27.json")
const PRICES = JSON.parse(readFileSync(path.resolve("config/prices-2026-12-26.json"), "utf8")) as {
  models: Record<string, { inputPerMTokUsd: number; outputPerMTokUsd: number }>
}
const SHIPPED_ROUTES = path.resolve("config/routes")

// Worst case over the O6 packet: crop tiles (768 px tile = 258 tokens), page text layer at 3 chars per token,
// prompt and crop description, and for the chart tasks Path I's tool schema (9,332 chars).
const CHART_IN = 4 * 258 + Math.ceil(24_355 / 3) + 300 + Math.ceil(9_332 / 3)
const CHECK_IN = 1_536 * 1.62 + Math.ceil(24_355 / 3) + 300
const TABLE_IN = 4 * 258 + Math.ceil(14_233 / 3) + 300

function usd(model: string, inTok: number, outTok: number): number {
  const p = PRICES.models[model]
  return (inTok * p.inputPerMTokUsd + outTok * p.outputPerMTokUsd) / 1_000_000
}

const table = loadRuleTableFromFs(path.resolve("config"), undefined, { rulesFile: CANDIDATE, mode: "eval-harness" })
const strip = (r: { id: string; task: string; model: string; fallbacks: readonly string[] }) => `${r.id}|${r.task}|${r.model}|${r.fallbacks.join(",")}`
const rowFor = (task: string) => {
  const row = table.rules.find((r) => r.task === task)
  if (!row) throw new Error(`no row for ${task}`)
  return row
}

describe("P2/P2b candidate route table", () => {
  it("AC-97@M1: is a candidate table: eval-harness loads it, runtime refuses it", () => {
    expect(table.candidate).toBe(true)
    expect(() => loadRuleTableFromFs(path.resolve("config"), undefined, { rulesFile: CANDIDATE, mode: "runtime" })).toThrow(/candidate/i)
  })

  it("AC-97@M1: lives outside config/routes, where chart-search start looks for the shipped table", () => {
    expect(path.dirname(CANDIDATE)).not.toBe(SHIPPED_ROUTES)
    expect(loadRuleTableFromFs(path.resolve("config")).candidate).toBe(false)
  })

  it("AC-97@M1: holds every shipped row unchanged except the check.second ceiling and token cap", () => {
    const shipped = loadRuleTableFromFs(path.resolve("config"))
    const candidateIds = new Set(table.rules.map(strip))
    for (const r of shipped.rules) expect(candidateIds.has(strip(r)), r.id).toBe(true)
  })

  it("AC-97@M1: has tier A primary and one tier-up fallback for chart series and table cells, ids from the catalog", () => {
    for (const task of ["extract.chart.series", "extract.table.cells"]) {
      const row = rowFor(task)
      expect(row.model).toBe("google/gemini-2.5-flash-lite")
      expect(row.fallbacks).toEqual(["google/gemini-3.1-flash-lite"])
      for (const id of [row.model, ...row.fallbacks]) expect(table.catalogById.has(id), id).toBe(true)
      expect(row.provider.allowFallbacks).toBe(false)
      expect(row.provider.dataCollection).toBe("deny")
      expect(row.provider.order.length).toBeGreaterThan(0)
    }
  })

  it("AC-97@M1: every ceiling is the catalog price times the call's maximum tokens, rounded up at 5 decimals", () => {
    const cases: [string, number, number][] = [
      ["extract.chart.series", CHART_IN, rowFor("extract.chart.series").params.maxOutputTokens],
      ["extract.table.cells", TABLE_IN, rowFor("extract.table.cells").params.maxOutputTokens],
      ["extract.check.second", CHECK_IN, rowFor("extract.check.second").params.maxOutputTokens],
    ]
    for (const [task, inTok, outTok] of cases) {
      const row = rowFor(task)
      const exact = usd(row.model, inTok, outTok)
      expect(row.costCeilingUsd, task).toBeGreaterThanOrEqual(exact)
      expect(row.costCeilingUsd, task).toBeLessThan(exact + 0.00001 + 1e-12)
    }
    expect(rowFor("extract.chart.series").params.maxOutputTokens).toBe(4096)
    expect(rowFor("extract.table.cells").params.maxOutputTokens).toBe(8192)
    expect(rowFor("extract.check.second").params.maxOutputTokens).toBe(256)
  })

  it("AC-97@M1: the route lookup finds a row for each P2/P2b task, so no estimate borrows another task's ceiling", () => {
    const lookup = loadRouteLookup({ CS_MODEL_RULES_FILE: CANDIDATE })
    for (const task of ["extract.chart.series", "extract.table.cells", "extract.check.second"] as const) {
      const est = lookup(task)
      expect(est.proxy, task).toBe(false)
      expect(est.costCeilingUsd, task).toBe(rowFor(task).costCeilingUsd)
    }
    expect(proxyNotices(lookup, ["extract.chart.series", "extract.table.cells", "extract.check.second"])).toEqual([])
  })

  it("AC-97@M1: the shipped table still has no chart or table row, so the lookup borrows there", () => {
    const est = routeLookupFromTable(loadRuleTableFromFs(path.resolve("config")), "no_train")("extract.chart.series")
    expect(est.proxy).toBe(true)
  })
})
