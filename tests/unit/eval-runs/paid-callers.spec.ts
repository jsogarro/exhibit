import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { createPaidCallers } from "../../../eval/cli-runtime"

const CANDIDATE = path.resolve("eval/candidates/routes-p2-2026-12-27.json")
const roots: string[] = []
const freshRoot = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cs-paid-callers-"))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("createPaidCallers with a candidate route table", () => {
  it("AC-97@M1: composes with CS_MODEL_RULES_FILE set to the candidate table and routes chart series to its row", async () => {
    const callers = await createPaidCallers({ CS_MODEL_RULES_FILE: CANDIDATE }, freshRoot())
    try {
      const candidateRow = loadRuleTableFromFs(path.resolve("config"), undefined, { rulesFile: CANDIDATE, mode: "eval-harness" })
        .rules.find((r) => r.task === "extract.chart.series")
      const decision = callers.gateway?.route({
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        task: "extract.chart.series",
        inputs: { imageCount: 1, approxInputTokens: 3_000, approxOutputTokens: 4_000, requiredCapabilities: ["vision", "json_schema"] },
        constraints: { privacy: "no_train", maxCostUsd: 1 },
        jobId: null,
      })
      expect(candidateRow).toBeDefined()
      expect(decision?.ruleId).toBe(candidateRow?.id)
    } finally {
      await callers.close()
    }
  })

  it("AC-97@M1: runtime compose still refuses a candidate table file", () => {
    const config = loadConfig({ CS_DATA_ROOT: freshRoot(), CS_MODEL_RULES_FILE: CANDIDATE }).config
    expect(() => compose(config, { role: "worker" })).toThrow(/candidate/i)
  })
})
