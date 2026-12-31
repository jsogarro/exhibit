import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"
import { releaseCheck } from "../../../scripts/release-check"

describe("shipped rule table release check", () => {
  it("AC-4: release:check passes the shipped config/routes table, and fails a synthetic gated table with one row's gate removed", () => {
    const repoRoot = process.cwd()
    const configDir = path.join(repoRoot, "config")
    const shipped = loadRuleTableFromFs(configDir)
    expect(shipped.candidate).toBe(false)
    expect(shipped.measure).toBe(false)
    expect(shipped.rules.length).toBeGreaterThan(0)

    const buildMinimalExport = (routesJson: string): string => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-routes-rel-"))
      mkdirSync(path.join(dir, "release"), { recursive: true })
      mkdirSync(path.join(dir, "config/routes"), { recursive: true })
      mkdirSync(path.join(dir, "config/models"), { recursive: true })
      cpSync(path.join(repoRoot, "release/allowlist.txt"), path.join(dir, "release/allowlist.txt"))
      writeFileSync(path.join(dir, "release/pdf-manifest.json"), JSON.stringify({ files: [] }))
      writeFileSync(
        path.join(dir, "criteria.milestones.json"),
        JSON.stringify({ milestones: [], criteria: {}, r7: [] }),
      )
      cpSync(path.join(configDir, "stage-map.json"), path.join(dir, "config/stage-map.json"))
      cpSync(path.join(configDir, "models"), path.join(dir, "config/models"), { recursive: true })
      cpSync(path.join(configDir, "prices-2026-12-24.json"), path.join(dir, "config/prices-2026-12-24.json"))
      writeFileSync(path.join(dir, "config/routes/routes-2026-12-24.1.json"), routesJson)
      return dir
    }

    // 1. Real shipped config/routes table passes release:check
    const realShippedJson = readFileSync(
      path.join(configDir, "routes/routes-2026-12-24.1.json"),
      "utf8",
    )
    const cleanDir = buildMinimalExport(realShippedJson)
    try {
      const res = releaseCheck({ exportDir: cleanDir, publicCi: true })
      expect(res.errors).toEqual([])
      expect(res).toMatchObject({ ok: true })
    } finally {
      rmSync(cleanDir, { recursive: true, force: true })
    }

    // 2. Synthetic gated table with one row's gate removed fails release:check
    const gatedWithGateRemoved = JSON.stringify(
      {
        schemaVersion: "cs.routes/1",
        date: "2026-12-24",
        rules: [
          {
            id: "chart-ungated-plant",
            task: "extract.chart.series",
            when: { capabilities: ["vision"] },
            model: "anthropic/claude-sonnet-4",
            fallbacks: [],
            provider: { order: ["Anthropic"], allowFallbacks: false, dataCollection: "deny", zdr: true },
            params: { temperature: 0, maxOutputTokens: 4096 },
            costCeilingUsd: 0.05,
          },
        ],
      },
      null,
      2,
    )
    const badDir = buildMinimalExport(gatedWithGateRemoved)
    try {
      const badRes = releaseCheck({ exportDir: badDir, publicCi: true })
      expect(badRes.ok).toBe(false)
      expect(badRes.errors.join("\n")).toContain("extract.chart.series")
    } finally {
      rmSync(badDir, { recursive: true, force: true })
    }
  })
})
