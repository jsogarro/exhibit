import { describe, expect, it, vi } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import { loadConfig } from "../../../core/config/load"
import { formatConfigPrint } from "../../../core/config/print"
import { DEFAULT_PRIVACY_LEVEL, formatFirstRunPrivacyNotice, isLoopbackBaseUrl } from "../../../core/domain/ai/privacy"
import { route, RouteError, type RouteRequest } from "../../../core/domain/ai/route"
import { validateRuleTable } from "../../../core/domain/ai/rule-table"
import type { StageMap } from "../../../core/domain/ai/stage-map"
import { TASKS } from "../../../core/domain/ai/tasks"

function stageForTask(t: string) {
  if (t.startsWith("extract.")) return { stage: "extraction" as const }
  if (t.startsWith("answer.")) return { stage: "answer" as const }
  if (t.startsWith("dashboard.") || t === "report.compose") return { stage: "compose" as const }
  return { stage: "exempt" as const, reason: "exempt" }
}

const STAGE_MAP: StageMap = Object.fromEntries(TASKS.map((t) => [t, stageForTask(t)])) as StageMap

const CATALOG = {
  date: "2026-12-24",
  models: [
    {
      id: "google/gemini-2.5-flash-lite",
      providers: ["Google"],
      capabilities: ["vision", "json_schema"] as const,
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "vendor/non-zdr-fallback",
      providers: ["Vendor"],
      capabilities: ["vision", "json_schema"] as const,
      contextLength: 128_000,
      zdr: false,
    },
    {
      id: "google/gemini-2.5-flash",
      providers: ["Google"],
      capabilities: ["vision", "json_schema"] as const,
      contextLength: 1_000_000,
      zdr: true,
    },
    {
      id: "local/llama-3.2-vision",
      providers: ["local"],
      capabilities: ["vision", "json_schema"] as const,
      contextLength: 128_000,
      zdr: true,
      local: true,
    },
  ],
}

const PRICES = {
  date: "2026-12-24",
  models: {
    "google/gemini-2.5-flash-lite": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "vendor/non-zdr-fallback": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.4 },
    "google/gemini-2.5-flash": { inputPerMTokUsd: 0.3, outputPerMTokUsd: 2.5 },
    "local/llama-3.2-vision": { inputPerMTokUsd: 0, outputPerMTokUsd: 0 },
  },
}

describe("privacy levels and routing", () => {
  it("AC-60: a fresh install routes at no_train and shows it at first run and in config print", () => {
    expect(DEFAULT_PRIVACY_LEVEL).toBe("no_train")
    const loaded = loadConfig({})
    expect(loaded.config.CS_PRIVACY_LEVEL).toBe("no_train")
    expect(loaded.sources.CS_PRIVACY_LEVEL).toBe("default")

    const printed = formatConfigPrint(loaded)
    expect(printed).toContain("CS_PRIVACY_LEVEL: no_train (from default)")

    const notice = formatFirstRunPrivacyNotice(loaded.config.CS_PRIVACY_LEVEL)
    expect(notice).toContain("no_train")

    expect(isLoopbackBaseUrl("http://127.0.0.1:11434/v1")).toBe(true)
    expect(isLoopbackBaseUrl("http://localhost:11434/v1")).toBe(true)
    expect(isLoopbackBaseUrl("ftp://127.0.0.1/v1")).toBe(false)
    expect(isLoopbackBaseUrl("not a url")).toBe(false)
    expect(isLoopbackBaseUrl("https://openrouter.ai/api/v1")).toBe(false)
  })

  it("AC-60: with zdr no returned model or fallback lacks ZDR; with local_only every model resolves to the local base URL; no eligible row fails policy before any network call", () => {
    const table = validateRuleTable({
      rawTable: {
        schemaVersion: "cs.routes/1",
        date: "2026-12-24",
        rules: [
          {
            id: "cloud-non-zdr",
            task: "extract.page.detect",
            when: { capabilities: ["vision"] },
            model: "vendor/non-zdr-fallback",
            fallbacks: [],
            provider: { order: ["Vendor"], allowFallbacks: false, dataCollection: "deny", zdr: false },
            params: { temperature: 0, maxOutputTokens: 2048 },
            costCeilingUsd: 0.01,
            validated: false,
          },
          {
            id: "cloud-zdr",
            task: "extract.page.detect",
            when: { capabilities: ["vision"] },
            model: "google/gemini-2.5-flash-lite",
            fallbacks: ["vendor/non-zdr-fallback", "google/gemini-2.5-flash"],
            provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny", zdr: true },
            params: { temperature: 0, maxOutputTokens: 2048 },
            costCeilingUsd: 0.02,
            validated: false,
          },
          {
            id: "local-vision",
            task: "extract.page.detect",
            when: { capabilities: ["vision"] },
            model: "local/llama-3.2-vision",
            fallbacks: ["google/gemini-2.5-flash-lite"],
            provider: { order: ["local"], allowFallbacks: false, dataCollection: "deny", zdr: true, local: true },
            params: { temperature: 0, maxOutputTokens: 2048 },
            costCeilingUsd: 0,
            validated: false,
          },
        ],
      },
      catalog: CATALOG,
      prices: PRICES,
      stageMap: STAGE_MAP,
      runSummaries: {},
      hasher: nodeHasher,
      mode: "runtime",
    })

    const baseReq: RouteRequest = {
      workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task: "extract.page.detect",
      inputs: { imageCount: 1 },
      constraints: { privacy: "zdr", maxCostUsd: 0.1 },
      jobId: "job_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    }

    // zdr skips cloud-non-zdr, picks cloud-zdr, and strips vendor/non-zdr-fallback from fallbacks
    const zdrDecision = route(table, baseReq)
    expect(zdrDecision.ruleId).toBe("cloud-zdr")
    expect(zdrDecision.model).toBe("google/gemini-2.5-flash-lite")
    expect(zdrDecision.provider.zdr).toBe(true)
    expect(zdrDecision.provider.dataCollection).toBe("deny")
    expect(zdrDecision.fallbacks).toEqual(["google/gemini-2.5-flash"])

    // local_only picks local-vision and strips non-local cloud fallback
    const localDecision = route(table, {
      ...baseReq,
      constraints: { privacy: "local_only", maxCostUsd: 0.1 },
    })
    expect(localDecision.ruleId).toBe("local-vision")
    expect(localDecision.model).toBe("local/llama-3.2-vision")
    expect(localDecision.provider.local).toBe(true)
    expect(localDecision.fallbacks).toEqual([])

    // No eligible row for zdr/local_only -> fails policy with zero fetch calls
    const cloudOnlyTable = validateRuleTable({
      rawTable: {
        schemaVersion: "cs.routes/1",
        date: "2026-12-24",
        rules: [
          {
            id: "cloud-only",
            task: "extract.page.detect",
            when: { capabilities: ["vision"] },
            model: "vendor/non-zdr-fallback",
            fallbacks: [],
            provider: { order: ["Vendor"], allowFallbacks: false, dataCollection: "allow", zdr: false },
            params: { temperature: 0, maxOutputTokens: 2048 },
            costCeilingUsd: 0.01,
            validated: false,
          },
        ],
      },
      catalog: CATALOG,
      prices: PRICES,
      stageMap: STAGE_MAP,
      runSummaries: {},
      hasher: nodeHasher,
      mode: "runtime",
    })

    const fetchSpy = vi.spyOn(globalThis, "fetch")
    try {
      for (const level of ["no_train", "zdr", "local_only"] as const) {
        try {
          route(cloudOnlyTable, { ...baseReq, constraints: { privacy: level, maxCostUsd: 0.1 } })
          expect.fail(`expected ${level} to fail policy`)
        } catch (err) {
          expect(err).toBeInstanceOf(RouteError)
          expect((err as RouteError).code).toBe("policy")
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
