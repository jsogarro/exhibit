import { mkdtempSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createPaidPreflight } from "../../../scripts/lib/paid-preflight"
import { guardChartCaller, parseLimit, parseRunFlags } from "../../../eval/run-support"
import { fakeChartCaller, noop, ROUTE } from "./fixtures"

const BASE = ["--gold", "/g", "--pdfs", "/p", "--out", "/o"]

describe("eval run flags", () => {
  it("AC-97@M1: a paid run refuses to start without --max-usd and --budget", () => {
    expect(() => parseRunFlags([...BASE, "--budget", "b"])).toThrow(/--max-usd/)
    expect(() => parseRunFlags([...BASE, "--max-usd", "5"])).toThrow(/--budget/)
  })

  it("AC-97@M1: --gold, --pdfs and --out are required", () => {
    expect(() => parseRunFlags(["--max-usd", "5", "--budget", "b"])).toThrow(/--gold/)
  })

  it("AC-97@M1: parses a full command line and defaults dry-run off", () => {
    const flags = parseRunFlags([...BASE, "--max-usd", "5", "--budget", "p2-m1", "--dry-run"], new Date("2026-12-28T10:00:00Z"))
    expect(flags).toMatchObject({ gold: "/g", pdfs: "/p", out: "/o", maxUsd: 5, budget: "p2-m1", dryRun: true, date: "2026-12-28" })
    expect(parseRunFlags([...BASE, "--max-usd", "5", "--budget", "b"]).dryRun).toBe(false)
  })

  it("AC-97@M1: --limit is an optional positive integer", () => {
    expect(parseLimit(BASE)).toBeUndefined()
    expect(parseLimit([...BASE, "--limit", "3"])).toBe(3)
    for (const bad of ["0", "-1", "2.5", "abc"]) {
      expect(() => parseLimit([...BASE, "--limit", bad])).toThrow(/--limit/)
    }
  })
})

describe("guarded chart caller", () => {
  it("AC-97@M1: stops before the call that would exceed the cap and records actual spend", async () => {
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "w10l-guard-"))
    const call = { task: "extract.chart.series", provider: "FakeProvider", model: "fake/vlm", caseId: "x", priceCeilingUsd: 1 }
    const guard = createPaidPreflight({ maxUsd: 2.5, budget: "guard-test", calls: [call, call], dataRoot, log: noop })
    const inner = fakeChartCaller(0, 1.2)
    const guarded = guardChartCaller(inner, guard, () => call)
    const req = { task: "extract.chart.series", method: "M2", chartId: "c", prompt: "p" } as const
    await guarded.call(req)
    await guarded.call(req)
    await expect(guarded.call(req)).rejects.toThrow(/exhausted/)
    expect(inner.requests).toHaveLength(2)
    expect(guard.getSpentUsd()).toBeCloseTo(2.4)
    expect(ROUTE.proxy).toBe(false)
  })
})
