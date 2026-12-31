import fs from "node:fs"

import { describe, expect, it, vi } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import { route, RouteError, type RouteRequest } from "../../../core/domain/ai/route"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import type { StageMap } from "../../../core/domain/ai/stage-map"
import { TASKS } from "../../../core/domain/ai/tasks"

function stageForTask(t: string) {
  if (t.startsWith("extract.")) return { stage: "extraction" as const }
  if (t.startsWith("answer.")) return { stage: "answer" as const }
  if (t.startsWith("dashboard.") || t === "report.compose") return { stage: "compose" as const }
  return { stage: "exempt" as const, reason: "exempt in test" }
}

const STAGE_MAP: StageMap = Object.fromEntries(TASKS.map((t) => [t, stageForTask(t)])) as StageMap

const CATALOG = {
  date: "2026-12-24",
  models: [
    {
      id: "google/gemini-2.5-flash-lite",
      providers: ["Google"],
      capabilities: ["vision", "json_schema", "long_context"] as const,
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "google/gemini-2.5-flash",
      providers: ["Google"],
      capabilities: ["vision", "json_schema", "long_context"] as const,
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "openai/text-embedding-3-small",
      providers: ["OpenAI"],
      capabilities: ["embeddings"] as const,
      contextLength: 8_192,
      zdr: false,
    },
  ],
}

const PRICES = {
  date: "2026-12-24",
  models: {
    "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "google/gemini-2.5-flash": { inputPerMTokUsd: 0.3, outputPerMTokUsd: 2.5 },
    "openai/text-embedding-3-small": { inputPerMTokUsd: 0.02, outputPerMTokUsd: 0 },
  },
}

function makeTable(rules: readonly Record<string, unknown>[]) {
  return validateRuleTable({
    rawTable: {
      schemaVersion: "cs.routes/1",
      date: "2026-12-24",
      catalogFile: "catalog-2026-12-24.json",
      pricesFile: "prices-2026-12-24.json",
      rules,
    },
    catalog: CATALOG,
    prices: PRICES,
    stageMap: STAGE_MAP,
    runSummaries: {},
    hasher: nodeHasher,
    mode: "runtime",
  })
}

const BASE_REQ: RouteRequest = {
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  task: "extract.page.detect",
  inputs: { imageCount: 1, approxInputTokens: 2000, approxOutputTokens: 500 },
  constraints: { privacy: "no_train", maxCostUsd: 0.05 },
  jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
}

describe("deterministic route()", () => {
  it("AC-59: route() returns the same decision on 1,000 calls with no I/O", () => {
    const table = makeTable([
      {
        id: "detect-primary",
        task: "extract.page.detect",
        when: { capabilities: ["vision", "json_schema"], maxImages: 2, tokensBelow: 100_000 },
        model: "google/gemini-2.5-flash-lite",
        fallbacks: ["google/gemini-2.5-flash"],
        provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
        params: { temperature: 0, maxOutputTokens: 2048 },
        costCeilingUsd: 0.01,
        validated: false,
      },
    ])

    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const fsReadSpy = vi.spyOn(fs, "readFileSync")
    try {
      const first = route(table, BASE_REQ)
      for (let i = 0; i < 1_000; i += 1) {
        expect(route(table, BASE_REQ)).toEqual(first)
      }
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(fsReadSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      fsReadSpy.mockRestore()
    }
  })

  it("AC-59: the first matching row wins and swapping rows changes the result", () => {
    const rowA = {
      id: "detect-z-first",
      task: "extract.page.detect",
      when: { capabilities: ["vision"] },
      model: "google/gemini-2.5-flash-lite",
      fallbacks: [],
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 2048 },
      costCeilingUsd: 0.01,
      validated: false,
    }
    const rowB = {
      id: "detect-a-second",
      task: "extract.page.detect",
      when: { capabilities: ["vision"] },
      model: "google/gemini-2.5-flash",
      fallbacks: [],
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      params: { temperature: 0, maxOutputTokens: 2048 },
      costCeilingUsd: 0.02,
      validated: false,
    }

    const t1 = makeTable([rowA, rowB])
    const t2 = makeTable([rowB, rowA])

    expect(route(t1, BASE_REQ).ruleId).toBe("detect-z-first")
    expect(route(t1, BASE_REQ).model).toBe("google/gemini-2.5-flash-lite")

    expect(route(t2, BASE_REQ).ruleId).toBe("detect-a-second")
    expect(route(t2, BASE_REQ).model).toBe("google/gemini-2.5-flash")

    // Spend filter reads only constraints.maxCostUsd
    expect(
      route(t2, { ...BASE_REQ, constraints: { privacy: "no_train", maxCostUsd: 0.015 } }).ruleId,
    ).toBe("detect-z-first")

    // Filtering by chartKind, language, maxImages, tokensBelow and fallback capability
    const constrained = makeTable([
      {
        ...rowA,
        id: "detect-constrained",
        when: { capabilities: ["vision"], maxImages: 1, tokensBelow: 5000, chartKind: ["line"], language: ["en"] },
        fallbacks: ["openai/text-embedding-3-small", "google/gemini-2.5-flash"],
      },
      { ...rowB, id: "detect-broad", when: { capabilities: ["vision"] } },
    ])
    const matched = route(constrained, {
      ...BASE_REQ,
      inputs: { imageCount: 1, approxInputTokens: 1000, chartKind: "line", language: "en", requiredCapabilities: ["json_schema"] },
    })
    expect(matched.ruleId).toBe("detect-constrained")
    expect(matched.fallbacks).toEqual(["google/gemini-2.5-flash"])

    // Wrong chartKind or language falls through to detect-broad
    expect(
      route(constrained, { ...BASE_REQ, inputs: { imageCount: 1, chartKind: "pie", language: "fr" } }).ruleId,
    ).toBe("detect-broad")
  })

  it("AC-59: a request with no eligible row fails policy; an optional capability with no row fails before any call", () => {
    const table = makeTable([
      {
        id: "detect-expensive",
        task: "extract.page.detect",
        when: { capabilities: ["vision"] },
        model: "google/gemini-2.5-flash-lite",
        fallbacks: [],
        provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
        params: { temperature: 0, maxOutputTokens: 2048 },
        costCeilingUsd: 0.5,
        validated: false,
      },
    ])

    // Budget too low -> policy error
    expect(() =>
      route(table, { ...BASE_REQ, constraints: { privacy: "no_train", maxCostUsd: 0.001 } }),
    ).toThrow(RouteError)
    try {
      route(table, { ...BASE_REQ, constraints: { privacy: "no_train", maxCostUsd: 0.001 } })
    } catch (err) {
      expect((err as RouteError).code).toBe("policy")
    }

    // Optional capabilities with no rows -> capability_unavailable or policy before any call
    for (const optTask of ["stt", "tts", "rerank", "embed.image"] as const) {
      try {
        route(table, { ...BASE_REQ, task: optTask, inputs: {} })
        expect.fail(`expected ${optTask} to throw`)
      } catch (err) {
        expect(err).toBeInstanceOf(RouteError)
        expect(["policy", "capability_unavailable"]).toContain((err as RouteError).code)
      }
    }
  })
})
