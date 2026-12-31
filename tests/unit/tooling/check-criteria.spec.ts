import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  checkAttestDir,
  checkCriteria,
  reconcileMilestones,
  type CriteriaConfig,
  type ListedTest,
  type RunTestResult,
} from "../../../scripts/check-criteria"

const ROOT = process.cwd()

function loadRealConfig(): CriteriaConfig {
  return JSON.parse(
    readFileSync(path.join(ROOT, "criteria.milestones.json"), "utf8"),
  ) as CriteriaConfig
}

function makeMiniConfig(overrides?: Partial<CriteriaConfig>): CriteriaConfig {
  const base: CriteriaConfig = {
    milestones: [
      {
        id: "M0",
        requires: { milestones: [], merges: ["wave/00-hygiene-gates"], records: ["attest:AC-6"] },
        closedAt: "2026-12-24T00:00:00Z",
        commit: "abc1234",
        mergeShas: ["m0sha"],
      },
      {
        id: "M1",
        requires: {
          milestones: ["M0"],
          merges: ["wave/01-p0-p1-vector-bench", "wave/02-p2-p2b-p5-harnesses"],
          records: [
            "prototypes:P0",
            "prototypes:P1-synthetic",
            "prototypes:P2",
            "prototypes:P2b",
            "prototypes:P5",
          ],
        },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M2",
        requires: { milestones: ["M0"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M3",
        requires: { milestones: ["M2"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M4",
        requires: { milestones: ["M3"], merges: [], records: ["attest:AC-96"] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M5",
        requires: { milestones: ["M2", "M4"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M6",
        requires: {
          milestones: ["M3", "M5"],
          merges: ["wave/12b-gated-rows"],
          records: ["attest:AC-97"],
        },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M7",
        requires: { milestones: ["M4", "M5", "M6"], merges: [], records: ["attest:AC-71-scanner-fpr"] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M8",
        requires: { milestones: ["M7"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M9",
        requires: { milestones: ["M8"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "M10",
        requires: { milestones: ["M7"], merges: [], records: [] },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
      {
        id: "MU",
        requires: {
          milestones: ["M0", "M4", "M5", "M7", "M8", "M10"],
          merges: [],
          records: [],
          tests: [{ file: "tests/ui/browser/settings/shipped-table.spec.ts", title: "settings: real table" }],
        },
        closedAt: null,
        commit: null,
        mergeShas: [],
      },
    ],
    criteria: {
      "AC-2": { tag: "v1", milestone: "M0" },
      "AC-3": { tag: "v1", milestone: "M0" },
      "AC-6": { tag: "v1", milestone: "M0", attest: true, attestOnly: true, attestParts: ["AC-6"] },
      "AC-7": { tag: "withdrawn", milestone: null },
      "AC-14": { tag: "v1", milestone: "M2" },
      "AC-16": { tag: "v1", milestone: "M2" },
      "AC-31": { tag: "v1", milestone: "M3" },
      "AC-36": { tag: "v1", milestone: "M5", stages: ["M7"] },
      "AC-49": { tag: "v1.x", milestone: "M12" },
      "AC-65": { tag: "v1", milestone: "M0" },
      "AC-72": { tag: "v1", milestone: "M7" },
      "AC-96": { tag: "v1", milestone: "M4", stages: ["M1"], attest: true, attestParts: ["AC-96"] },
      "UI-3": { tag: "v1", milestone: "MU" },
      "UI-30": { tag: "v1", milestone: "MU" },
      "UI-56": { tag: "v1", milestone: "MU" },
    },
    r7: [
      { r7: 1, ac: "AC-16", part: "a", milestone: "M2", file: "tests/unit/dataroot/txn-guard.spec.ts" },
      { r7: 1, ac: "AC-16", part: "b", milestone: "M2", file: "tests/unit/dataroot/txn-guard.spec.ts" },
      { r7: 1, ac: "AC-16", part: "d", milestone: "M3", file: "tests/unit/dataroot/txn-guard.spec.ts" },
      { r7: 2, ac: "AC-14", part: null, milestone: "M2", file: "tests/contract/blob.contract.ts" },
    ],
  }
  return { ...base, ...overrides }
}

function passing(
  file: string,
  leafTitle: string,
  opts?: { readonly fullName?: string; readonly project?: string; readonly source?: "vitest" | "playwright" | "playwright-ui" },
): { readonly listed: ListedTest; readonly run: RunTestResult } {
  const project = opts?.project ?? "unit"
  const source = opts?.source ?? "vitest"
  const fullName = opts?.fullName ?? leafTitle
  return {
    listed: { file, leafTitle, fullName, project, source },
    run: { file, leafTitle, fullName, project, source, status: "passed" },
  }
}

describe("check:criteria", () => {
  it("AC-1: a prefix collision does not satisfy a criterion", () => {
    const cfg = makeMiniConfig()
    const items = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/b.spec.ts", "AC-36: other"),
      passing("tests/unit/d.spec.ts", "mentions AC-3 in the middle"),
      passing("tests/browser/c.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    const res = checkCriteria({
      config: cfg,
      listed: items.map((i) => i.listed),
      results: items.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join("\n")).toContain("AC-3")
  })

  it("AC-1: closing M4 refuses a missing AC-22@M4 index-batch test (O14)", () => {
    const closedAt = { closedAt: "2026-12-27T00:00:00Z", commit: "abc", mergeShas: [] }
    const requires = { milestones: [], merges: [], records: [] }
    const cfg: CriteriaConfig = {
      milestones: [{ id: "M3", requires, ...closedAt }, { id: "M4", requires, ...closedAt }],
      criteria: { "AC-22": loadRealConfig().criteria["AC-22"] },
      r7: [],
    }
    const run = (titles: readonly string[]) => {
      const items = titles.map((t) => passing("tests/integration/index/cancel.spec.ts", t))
      return checkCriteria({ config: cfg, listed: items.map((i) => i.listed), results: items.map((i) => i.run), mergeSubjects: [], hasSourceHistory: true })
    }
    const missing = run(["AC-22: cancellation is honoured between pages"])
    expect(missing.ok).toBe(false)
    expect(missing.errors.join("\n")).toContain("AC-22@M4")
    expect(run(["AC-22: cancellation is honoured between pages", "AC-22@M4: cancellation is honoured between index batches"]).ok).toBe(true)
  })

  it("AC-1: a base clause is not satisfied by a staged test", () => {
    const cfg = makeMiniConfig()
    const closed = cfg.milestones.map((m) =>
      ["M0", "M2", "M3", "M4", "M5"].includes(m.id)
        ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] }
        : m,
    )
    const items = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
      passing("tests/contract/blob.contract.ts", "AC-14: [r7#2] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1a] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1b] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1d] ok"),
      passing("tests/unit/a.spec.ts", "AC-31: ok"),
      passing("tests/unit/a.spec.ts", "AC-96: ok"),
      passing("tests/unit/a.spec.ts", "AC-36@M7: staged only"),
    ]
    const res = checkCriteria({
      config: { ...cfg, milestones: closed },
      listed: items.map((i) => i.listed),
      results: items.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(res.ok).toBe(false)
    expect(res.errors.join("\n")).toMatch(/missing.*\bAC-36\b/i)
  })

  it("AC-1: unknown, withdrawn or unstaged ids fail", () => {
    const cfg = makeMiniConfig()
    for (const badTitle of ["AC-999: unknown", "AC-7: withdrawn", "AC-31@M4: unstaged"]) {
      const items = [
        passing("tests/unit/a.spec.ts", "AC-2: ok"),
        passing("tests/unit/a.spec.ts", "AC-3: ok"),
        passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
        passing("tests/unit/bad.spec.ts", badTitle),
      ]
      const res = checkCriteria({
        config: cfg,
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        hasSourceHistory: true,
      })
      expect(res.ok, `expected failure for "${badTitle}"`).toBe(false)
    }
  })

  it("AC-1: v1.x and SaaS ids are exempt until their milestone closes; [attest] parts are skipped", () => {
    const cfg = makeMiniConfig()
    const items = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    const res = checkCriteria({
      config: cfg,
      listed: items.map((i) => i.listed),
      results: items.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(res.errors).toEqual([])
    expect(res.ok).toStrictEqual(true)
  })

  it("AC-1: the id is read from the leaf test name, so a test nested in describe counts", () => {
    const cfg = makeMiniConfig()
    const nestedOk = [
      passing("tests/unit/a.spec.ts", "AC-2: nested", { fullName: "group > AC-2: nested" }),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    const okRes = checkCriteria({
      config: cfg,
      listed: nestedOk.map((i) => i.listed),
      results: nestedOk.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(okRes.ok).toBe(true)

    const describeOnly = [
      passing("tests/unit/a.spec.ts", "y", { fullName: "AC-2: x > y" }),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    const badRes = checkCriteria({
      config: cfg,
      listed: describeOnly.map((i) => i.listed),
      results: describeOnly.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(badRes.ok).toBe(false)
    expect(badRes.errors.join("\n")).toContain("AC-2")
  })

  it("AC-1: a UI id is matched exactly and read from the UI Playwright config", () => {
    const cfg = makeMiniConfig()
    const baseItems = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    // While MU is open, UI ids are exempt
    const openRes = checkCriteria({
      config: cfg,
      listed: baseItems.map((i) => i.listed),
      results: baseItems.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(openRes.ok).toBe(true)

    // Unknown UI-99 fails even while MU is open
    const unknownUi = [
      ...baseItems,
      passing("tests/ui/browser/x.spec.ts", "UI-99: unknown", {
        project: "desktop-light",
        source: "playwright-ui",
      }),
    ]
    const unknownRes = checkCriteria({
      config: cfg,
      listed: unknownUi.map((i) => i.listed),
      results: unknownUi.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(unknownRes.ok).toBe(false)
    expect(unknownRes.errors.join("\n")).toContain("UI-99")

    // Once MU is closed, only UI-30 present -> UI-3 missing (not satisfied by UI-30 prefix)
    const closedMu = cfg.milestones.map((m) =>
      m.id === "M1"
        ? m
        : { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] },
    )
    const withUi30 = [
      ...baseItems,
      passing("tests/contract/blob.contract.ts", "AC-14: [r7#2] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1a] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1b] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1d] ok"),
      passing("tests/unit/a.spec.ts", "AC-31: ok"),
      passing("tests/unit/a.spec.ts", "AC-36: ok"),
      passing("tests/unit/a.spec.ts", "AC-36@M7: ok"),
      passing("tests/unit/a.spec.ts", "AC-72: ok"),
      passing("tests/unit/a.spec.ts", "AC-96: ok"),
      passing("tests/ui/browser/a.spec.ts", "UI-30: ok", {
        project: "desktop-light",
        source: "playwright-ui",
      }),
      passing("tests/ui/browser/voice/v.spec.ts", "UI-56: ok", {
        project: "voice",
        source: "playwright-ui",
      }),
      passing("tests/ui/browser/settings/shipped-table.spec.ts", "settings: real table", {
        project: "desktop-light",
        source: "playwright-ui",
      }),
    ]
    const muRes = checkCriteria({
      config: { ...cfg, milestones: closedMu },
      listed: withUi30.map((i) => i.listed),
      results: withUi30.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'", "Merge branch 'wave/12b-gated-rows'"],
      hasSourceHistory: true,
    })
    expect(muRes.ok).toBe(false)
    expect(muRes.errors.join("\n")).toContain("UI-3")
    expect(muRes.errors.join("\n")).not.toContain("UI-30")
  })

  it("AC-1: a criterion whose only test is a Playwright test is found", () => {
    const cfg = makeMiniConfig()
    const items = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/matrix.spec.ts", "AC-65: matrix renders", {
        project: "browser",
        source: "playwright",
      }),
    ]
    const res = checkCriteria({
      config: cfg,
      listed: items.map((i) => i.listed),
      results: items.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(res.ok).toStrictEqual(true)
  })

  it("AC-1: a test that skips itself at run time, or is skip or todo, does not satisfy its criterion", () => {
    const cfg = makeMiniConfig()
    for (const status of ["skipped", "todo", "pending"] as const) {
      const items = [
        passing("tests/unit/a.spec.ts", "AC-2: ok"),
        passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
      ]
      const res = checkCriteria({
        config: cfg,
        listed: [
          ...items.map((i) => i.listed),
          { file: "tests/unit/c.spec.ts", leafTitle: "AC-3: skipped", fullName: "AC-3: skipped", project: "unit", source: "vitest" },
        ],
        results: [
          ...items.map((i) => i.run),
          { file: "tests/unit/c.spec.ts", leafTitle: "AC-3: skipped", fullName: "AC-3: skipped", project: "unit", source: "vitest", status },
        ],
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        hasSourceHistory: true,
      })
      expect(res.ok, `status ${status} must not satisfy AC-3`).toBe(false)
      expect(res.errors.join("\n")).toContain("AC-3")
    }
  })

  it("AC-1: a configured run report that is missing or older than the run fails", () => {
    const cfg = makeMiniConfig()
    const baseItems = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/ui/u.spec.ts", "AC-3: ok", { project: "ui" }),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]

    // Passes when vitest-ui report is present
    const withUiReport = checkCriteria({
      config: cfg,
      listed: baseItems.map((i) => i.listed),
      results: baseItems.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
      requiredReports: ["vitest-unit.json", "vitest-ui.json", "playwright.json"],
      presentReports: {
        "vitest-unit.json": 2000,
        "vitest-ui.json": 2000,
        "playwright.json": 2000,
      },
      minReportTimeMs: 1000,
    })
    expect(withUiReport.ok).toBe(true)

    // Missing vitest-ui.json fails
    const missingUiReport = checkCriteria({
      config: cfg,
      listed: baseItems.map((i) => i.listed),
      results: baseItems.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
      requiredReports: ["vitest-unit.json", "vitest-ui.json", "playwright.json"],
      presentReports: {
        "vitest-unit.json": 2000,
        "playwright.json": 2000,
      },
      minReportTimeMs: 1000,
    })
    expect(missingUiReport.ok).toBe(false)
    expect(missingUiReport.errors.join("\n")).toContain("vitest-ui.json")

    // Stale playwright-ui.json fails
    const staleReport = checkCriteria({
      config: cfg,
      listed: baseItems.map((i) => i.listed),
      results: baseItems.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
      requiredReports: ["vitest-unit.json", "playwright.json", "playwright-ui.json"],
      presentReports: {
        "vitest-unit.json": 2000,
        "playwright.json": 2000,
        "playwright-ui.json": 500,
      },
      minReportTimeMs: 1000,
    })
    expect(staleReport.ok).toBe(false)
    expect(staleReport.errors.join("\n")).toContain("playwright-ui.json")

    // Project-scoped UI test: passes when listed only in voice and passing; fails when skipped in voice or skipped in one of two projects
    const closedMu = cfg.milestones.map((m) =>
      m.id === "M1"
        ? m
        : { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] },
    )
    const muAllListed: ListedTest[] = [
      ...baseItems.map((i) => i.listed),
      { file: "tests/contract/blob.contract.ts", leafTitle: "AC-14: [r7#2] ok", fullName: "AC-14: [r7#2] ok", project: "contract", source: "vitest" },
      { file: "tests/unit/dataroot/txn-guard.spec.ts", leafTitle: "AC-16: [r7#1a] ok", fullName: "AC-16: [r7#1a] ok", project: "unit", source: "vitest" },
      { file: "tests/unit/dataroot/txn-guard.spec.ts", leafTitle: "AC-16: [r7#1b] ok", fullName: "AC-16: [r7#1b] ok", project: "unit", source: "vitest" },
      { file: "tests/unit/dataroot/txn-guard.spec.ts", leafTitle: "AC-16: [r7#1d] ok", fullName: "AC-16: [r7#1d] ok", project: "unit", source: "vitest" },
      { file: "tests/unit/a.spec.ts", leafTitle: "AC-31: ok", fullName: "AC-31: ok", project: "unit", source: "vitest" },
      { file: "tests/unit/a.spec.ts", leafTitle: "AC-36: ok", fullName: "AC-36: ok", project: "unit", source: "vitest" },
      { file: "tests/unit/a.spec.ts", leafTitle: "AC-36@M7: ok", fullName: "AC-36@M7: ok", project: "unit", source: "vitest" },
      { file: "tests/unit/a.spec.ts", leafTitle: "AC-72: ok", fullName: "AC-72: ok", project: "unit", source: "vitest" },
      { file: "tests/unit/a.spec.ts", leafTitle: "AC-96: ok", fullName: "AC-96: ok", project: "unit", source: "vitest" },
      { file: "tests/ui/browser/m.spec.ts", leafTitle: "UI-3: ok", fullName: "UI-3: ok", project: "desktop-light", source: "playwright-ui" },
      { file: "tests/ui/browser/m.spec.ts", leafTitle: "UI-3: ok", fullName: "UI-3: ok", project: "desktop-dark", source: "playwright-ui" },
      { file: "tests/ui/browser/l.spec.ts", leafTitle: "UI-30: ok", fullName: "UI-30: ok", project: "desktop-light", source: "playwright-ui" },
      { file: "tests/ui/browser/voice/v.spec.ts", leafTitle: "UI-56: voice ok", fullName: "UI-56: voice ok", project: "voice", source: "playwright-ui" },
      { file: "tests/ui/browser/settings/shipped-table.spec.ts", leafTitle: "settings: real table", fullName: "settings: real table", project: "desktop-light", source: "playwright-ui" },
    ]
    const allPassRuns: RunTestResult[] = muAllListed.map((t) => ({ ...t, status: "passed" }))
    expect(
      checkCriteria({
        config: { ...cfg, milestones: closedMu },
        listed: muAllListed,
        results: allPassRuns,
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'", "Merge branch 'wave/12b-gated-rows'"],
        hasSourceHistory: true,
      }).ok,
    ).toBe(true)

    const skippedOneProject = allPassRuns.map((r) =>
      r.leafTitle === "UI-3: ok" && r.project === "desktop-dark" ? { ...r, status: "skipped" as const } : r,
    )
    const skipRes = checkCriteria({
      config: { ...cfg, milestones: closedMu },
      listed: muAllListed,
      results: skippedOneProject,
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'", "Merge branch 'wave/12b-gated-rows'"],
      hasSourceHistory: true,
    })
    expect(skipRes.ok).toBe(false)
    expect(skipRes.errors.join("\n")).toContain("UI-3")

    const skippedVoice = allPassRuns.map((r) =>
      r.leafTitle === "UI-56: voice ok" ? { ...r, status: "skipped" as const } : r,
    )
    expect(
      checkCriteria({
        config: { ...cfg, milestones: closedMu },
        listed: muAllListed,
        results: skippedVoice,
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'", "Merge branch 'wave/12b-gated-rows'"],
        hasSourceHistory: true,
      }).ok,
    ).toBe(false)
  })

  it("AC-1: once a §18.1 row's milestone is closed, its [r7#n] test must exist under the named AC", () => {
    const cfg = makeMiniConfig()
    const closedM2 = cfg.milestones.map((m) =>
      m.id === "M0" || m.id === "M2"
        ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] }
        : m,
    )
    // M2 closed: requires 1a, 1b, 2, does NOT demand 1d (which is M3)
    const itemsM2 = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
      passing("tests/contract/blob.contract.ts", "AC-14: [r7#2] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1a] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1b] ok"),
    ]
    expect(
      checkCriteria({
        config: { ...cfg, milestones: closedM2 },
        listed: itemsM2.map((i) => i.listed),
        results: itemsM2.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        hasSourceHistory: true,
      }).ok,
    ).toBe(true)

    // Missing 1b (even though 1a is present) -> fails naming r7#1b
    const missing1b = itemsM2.filter((i) => !i.listed.leafTitle.includes("[r7#1b]"))
    const res1b = checkCriteria({
      config: { ...cfg, milestones: closedM2 },
      listed: missing1b.map((i) => i.listed),
      results: missing1b.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(res1b.ok).toBe(false)
    expect(res1b.errors.join("\n")).toContain("r7#1b")

    // Verify real criteria.milestones.json carries all 23 r7 rows with valid milestones & files
    const realCfg = loadRealConfig()
    expect(realCfg.r7).toHaveLength(23)
    const ids = realCfg.r7.map((r) => `${String(r.r7)}${r.part ?? ""}`)
    expect(new Set(ids).size).toBe(23)
    expect(realCfg.r7.find((r) => r.r7 === 1 && r.part === "a")?.milestone).toBe("M2")
    expect(realCfg.r7.find((r) => r.r7 === 1 && r.part === "d")?.milestone).toBe("M3")
    expect(realCfg.r7.find((r) => r.r7 === 1 && r.part === "e")?.milestone).toBe("M4")
    expect(realCfg.r7.find((r) => r.r7 === 10 && r.part === "a")?.milestone).toBe("M7")
  })

  it("AC-1: release:check --attest refuses a staged record standing in for a base record", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-attest-"))
    try {
      writeFileSync(path.join(dir, "AC-6.json"), JSON.stringify({ id: "AC-6", ok: true }), "utf8")
      writeFileSync(
        path.join(dir, "AC-96@M1.json"),
        JSON.stringify({ id: "AC-96@M1", ok: true }),
        "utf8",
      )
      const cfg = makeMiniConfig()
      const closedM4 = cfg.milestones.map((m) =>
        ["M0", "M2", "M3", "M4"].includes(m.id)
          ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] }
          : m,
      )
      const res = checkAttestDir({ ...cfg, milestones: closedM4 }, dir)
      expect(res.ok).toBe(false)
      expect(res.errors.join("\n")).toContain("AC-96")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("AC-1: a milestone is closed only when its closure predicate holds", () => {
    const cfg = makeMiniConfig()

    // Closed M8 while M7 is open -> fails
    const badOrder = cfg.milestones.map((m) =>
      m.id === "M8" ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: [] } : m,
    )
    const items = [
      passing("tests/unit/a.spec.ts", "AC-2: ok"),
      passing("tests/unit/a.spec.ts", "AC-3: ok"),
      passing("tests/browser/a.spec.ts", "AC-65: ok", { project: "browser", source: "playwright" }),
    ]
    expect(
      checkCriteria({
        config: { ...cfg, milestones: badOrder },
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        hasSourceHistory: true,
      }).ok,
    ).toBe(false)

    // M2 closes while M1 is open (M1 is parallel with M2-M3)
    const m2WithoutM1 = cfg.milestones.map((m) =>
      m.id === "M0" || m.id === "M2"
        ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] }
        : m,
    )
    const itemsM2 = [
      ...items,
      passing("tests/contract/blob.contract.ts", "AC-14: [r7#2] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1a] ok"),
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1b] ok"),
    ]
    expect(
      checkCriteria({
        config: { ...cfg, milestones: m2WithoutM1 },
        listed: itemsM2.map((i) => i.listed),
        results: itemsM2.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        hasSourceHistory: true,
      }).ok,
    ).toBe(true)

    // Closed M6 missing wave/12b-gated-rows merge -> fails
    const closedM6 = cfg.milestones.map((m) =>
      ["M0", "M2", "M3", "M4", "M5", "M6"].includes(m.id)
        ? { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] }
        : m,
    )
    const itemsM6 = [
      ...itemsM2,
      passing("tests/unit/dataroot/txn-guard.spec.ts", "AC-16: [r7#1d] ok"),
      passing("tests/unit/a.spec.ts", "AC-31: ok"),
      passing("tests/unit/a.spec.ts", "AC-36: ok"),
      passing("tests/unit/a.spec.ts", "AC-96: ok"),
    ]
    const m6MissingMerge = checkCriteria({
      config: { ...cfg, milestones: closedM6 },
      listed: itemsM6.map((i) => i.listed),
      results: itemsM6.map((i) => i.run),
      mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
      hasSourceHistory: true,
    })
    expect(m6MissingMerge.ok).toBe(false)
    expect(m6MissingMerge.errors.join("\n")).toContain("wave/12b-gated-rows")

    // Reconcile tests in a temp dir
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-reconcile-"))
    try {
      const attestDir = path.join(tmp, "attest")
      const recordsDir = path.join(tmp, "prototypes")
      mkdirSync(attestDir, { recursive: true })
      mkdirSync(recordsDir, { recursive: true })

      // Reconcile refuses without both --attest and --records
      expect(() =>
        reconcileMilestones({
          config: cfg,
          listed: items.map((i) => i.listed),
          results: items.map((i) => i.run),
          mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
          headCommit: "deadbeef",
          attestDir: "",
          recordsDir,
        }),
      ).toThrow(/--attest/i)

      // M0 stays open without attest:AC-6
      const openM0Cfg = {
        ...cfg,
        milestones: cfg.milestones.map((m) => ({
          ...m,
          closedAt: null,
          commit: null,
          mergeShas: [],
        })),
      }
      const noAc6 = reconcileMilestones({
        config: openM0Cfg,
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        headCommit: "deadbeef",
        attestDir,
        recordsDir,
      })
      expect(noAc6.flipped).toEqual([])

      // Filing attest:AC-6 with no later merge lets next reconcile flip M0
      writeFileSync(path.join(attestDir, "AC-6.json"), JSON.stringify({ id: "AC-6" }), "utf8")
      const flippedM0 = reconcileMilestones({
        config: openM0Cfg,
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        headCommit: "deadbeef",
        attestDir,
        recordsDir,
      })
      expect(flippedM0.flipped).toEqual(["M0"])

      // Idempotent second run flips nothing
      const secondRun = reconcileMilestones({
        config: flippedM0.config,
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'"],
        headCommit: "deadbeef",
        attestDir,
        recordsDir,
      })
      expect(secondRun.flipped).toEqual([])

      // P1-synthetic alone does NOT close M1; all 5 prototype records close M1
      const itemsWithM1 = [...items, passing("tests/unit/bench.spec.ts", "AC-96@M1: bench ok")]
      writeFileSync(path.join(recordsDir, "P1-synthetic.json"), "{}", "utf8")
      const onlyP1 = reconcileMilestones({
        config: flippedM0.config,
        listed: itemsWithM1.map((i) => i.listed),
        results: itemsWithM1.map((i) => i.run),
        mergeSubjects: [
          "Merge branch 'wave/00-hygiene-gates'",
          "Merge branch 'wave/01-p0-p1-vector-bench'",
          "Merge branch 'wave/02-p2-p2b-p5-harnesses'",
        ],
        headCommit: "deadbeef",
        attestDir,
        recordsDir,
      })
      expect(onlyP1.flipped).not.toContain("M1")

      for (const name of ["P0", "P2", "P2b", "P5"]) {
        writeFileSync(path.join(recordsDir, `${name}.json`), "{}", "utf8")
      }
      const allPrototypes = reconcileMilestones({
        config: flippedM0.config,
        listed: itemsWithM1.map((i) => i.listed),
        results: itemsWithM1.map((i) => i.run),
        mergeSubjects: [
          "Merge branch 'wave/00-hygiene-gates'",
          "Merge branch 'wave/01-p0-p1-vector-bench'",
          "Merge branch 'wave/02-p2-p2b-p5-harnesses'",
        ],
        headCommit: "deadbeef",
        attestDir,
        recordsDir,
      })
      expect(allPrototypes.flipped).toContain("M1")

      // Source-only skip in a one-commit export (hasSourceHistory: false) skips ancestry & attest while still enforcing order and passing tests
      const exportCheck = checkCriteria({
        config: cfg,
        listed: items.map((i) => i.listed),
        results: items.map((i) => i.run),
        mergeSubjects: [],
        hasSourceHistory: false,
      })
      expect(exportCheck.ok).toBe(true)
      expect(exportCheck.skips.some((s) => s.includes("skipped: source-only"))).toBe(true)

      // Closed MU missing requires.tests fails
      const closedMuNoShipped = cfg.milestones.map((m) =>
        m.id === "M1"
          ? m
          : { ...m, closedAt: "2026-12-24T00:00:00Z", commit: "abc", mergeShas: ["s"] },
      )
      const muNoShipped = checkCriteria({
        config: { ...cfg, milestones: closedMuNoShipped },
        listed: [
          ...itemsM6.map((i) => i.listed),
          { file: "tests/unit/a.spec.ts", leafTitle: "AC-36@M7: ok", fullName: "AC-36@M7: ok", project: "unit", source: "vitest" },
          { file: "tests/unit/a.spec.ts", leafTitle: "AC-72: ok", fullName: "AC-72: ok", project: "unit", source: "vitest" },
          { file: "tests/ui/browser/a.spec.ts", leafTitle: "UI-3: ok", fullName: "UI-3: ok", project: "desktop-light", source: "playwright-ui" },
          { file: "tests/ui/browser/a.spec.ts", leafTitle: "UI-30: ok", fullName: "UI-30: ok", project: "desktop-light", source: "playwright-ui" },
          { file: "tests/ui/browser/v.spec.ts", leafTitle: "UI-56: ok", fullName: "UI-56: ok", project: "voice", source: "playwright-ui" },
        ],
        results: [
          ...itemsM6.map((i) => i.run),
          { file: "tests/unit/a.spec.ts", leafTitle: "AC-36@M7: ok", fullName: "AC-36@M7: ok", project: "unit", source: "vitest", status: "passed" },
          { file: "tests/unit/a.spec.ts", leafTitle: "AC-72: ok", fullName: "AC-72: ok", project: "unit", source: "vitest", status: "passed" },
          { file: "tests/ui/browser/a.spec.ts", leafTitle: "UI-3: ok", fullName: "UI-3: ok", project: "desktop-light", source: "playwright-ui", status: "passed" },
          { file: "tests/ui/browser/a.spec.ts", leafTitle: "UI-30: ok", fullName: "UI-30: ok", project: "desktop-light", source: "playwright-ui", status: "passed" },
          { file: "tests/ui/browser/v.spec.ts", leafTitle: "UI-56: ok", fullName: "UI-56: ok", project: "voice", source: "playwright-ui", status: "passed" },
        ],
        mergeSubjects: ["Merge branch 'wave/00-hygiene-gates'", "Merge branch 'wave/12b-gated-rows'"],
        hasSourceHistory: true,
      })
      expect(muNoShipped.ok).toBe(false)
      expect(muNoShipped.errors.join("\n")).toContain("shipped-table.spec.ts")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // Sanity check real repo config loads and has all 144 ACs + 58 UIs
    const realCfg = loadRealConfig()
    const acIds = Object.keys(realCfg.criteria).filter((k) => k.startsWith("AC-"))
    const uiIds = Object.keys(realCfg.criteria).filter((k) => k.startsWith("UI-"))
    expect(acIds).toHaveLength(144)
    expect(uiIds).toHaveLength(58)
    expect(execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ROOT, encoding: "utf8" }).trim()).toBe("true")
  })
})
