import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { compose } from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { route } from "../../../core/domain/ai/route"
import { createFixtureConfigDir } from "../../helpers/fixture-config"

describe("fixtureConfigDir helper", () => {
  it("AC-59: fixtureConfigDir adds fixture rows only for tasks the shipped table lacks and the loader reads them through CS_CONFIG_DIR", async () => {
    const shippedTable = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    const shippedEmbedRow = shippedTable.rules.find((r) => r.task === "embed.text")
    expect(shippedEmbedRow).toBeDefined()

    const fixtureDir = path.join(process.cwd(), "tests/fixtures/routes/answer-sample")
    const fixture = createFixtureConfigDir({ fixtureDirs: [fixtureDir] })
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "exhibit-fixcfg-data-"))
    try {
      // Loader reads configDir and resolves eval/runs beside configDir automatically
      const merged = loadRuleTableFromFs(fixture.configDir)

      // Shipped embed.text row wins over fixture's embed.text row
      const mergedEmbedRows = merged.rules.filter((r) => r.task === "embed.text")
      expect(mergedEmbedRows.some((r) => r.id === shippedEmbedRow?.id)).toBe(true)
      expect(mergedEmbedRows.some((r) => r.id === "fixture-embed-should-not-win")).toBe(false)

      // Fixture gated answer.write row was added and admitted via copied run summary
      const answerDecision = route(merged, {
        workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        task: "answer.write",
        inputs: { approxInputTokens: 1000 },
        constraints: { privacy: "no_train", maxCostUsd: 0.2 },
        jobId: null,
      })
      expect(answerDecision.ruleId).toBe("fixture-answer-write-v1")

      // Removing the copied run summary makes the gated row fail to load
      rmSync(path.join(fixture.runsDir, "fixture-answer-write-run.json"))
      expect(() => loadRuleTableFromFs(fixture.configDir)).toThrow()

      // Fresh fixture loaded via CS_CONFIG_DIR through compose() routes answer.write
      const fixture2 = createFixtureConfigDir({ fixtureDirs: [fixtureDir] })
      try {
        const { config } = loadConfig({
          CS_DATA_ROOT: dataRoot,
          CS_CONFIG_DIR: fixture2.configDir,
        })
        const container = compose(config, { role: "web" })
        try {
          const decision = container.gateway.route({
            workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            task: "answer.write",
            inputs: { approxInputTokens: 1000 },
            constraints: { privacy: "no_train", maxCostUsd: 0.2 },
            jobId: null,
          })
          expect(decision.ruleId).toBe("fixture-answer-write-v1")
        } finally {
          await container.close()
        }
      } finally {
        fixture2.cleanup()
      }
    } finally {
      fixture.cleanup()
      rmSync(dataRoot, { recursive: true, force: true })
    }
  })
})
