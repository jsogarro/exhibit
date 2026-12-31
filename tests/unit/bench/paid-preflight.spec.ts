import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  BudgetExceededError,
  createPaidPreflight,
  parsePaidCliFlags,
  type PlannedCall,
} from "../../../scripts/lib/paid-preflight"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe("scripts/lib/paid-preflight", () => {
  it("tooling: a paid script prints its plan and makes no call above --max-usd", async () => {
    expect(() => parsePaidCliFlags(["--budget", "b1"])).toThrow(/--max-usd/)
    expect(() => parsePaidCliFlags(["--max-usd", "1"])).toThrow(/--budget/)
    expect(() => parsePaidCliFlags(["--max-usd", "0", "--budget", "b1"])).toThrow(/--max-usd/)
    expect(() => parsePaidCliFlags(["--max-usd", "-5", "--budget", "b1"])).toThrow(/--max-usd/)

    const parsed = parsePaidCliFlags(["--max-usd", "0.5", "--budget", "p0-run"])
    expect(parsed.maxUsd).toBe(0.5)
    expect(parsed.budget).toBe("p0-run")

    const dir = makeTempDir("exhibit-spend-")
    const dataRoot = path.join(dir, "data-root")

    // One model serving two tasks is counted twice from the explicit (task, provider, model, case) call list.
    const dualTaskCalls: readonly PlannedCall[] = [
      {
        task: "embeddings",
        provider: "openrouter",
        model: "shared-model",
        caseId: "c1",
        priceCeilingUsd: 0.3,
        maxRetries: 0,
      },
      {
        task: "rerank",
        provider: "openrouter",
        model: "shared-model",
        caseId: "c1",
        priceCeilingUsd: 0.3,
        maxRetries: 0,
      },
    ]

    const logs: string[] = []
    let transportCalls = 0
    expect(() =>
      createPaidPreflight({
        maxUsd: 0.5,
        budget: "dual-task",
        dataRoot,
        calls: dualTaskCalls,
        log: (line) => logs.push(line),
      }),
    ).toThrow(BudgetExceededError)
    expect(logs.join("\n")).toContain("0.6000")
    expect(transportCalls).toBe(0)

    // Retries must be included in preflight worst-case cost before the first call.
    const retryCalls: readonly PlannedCall[] = [
      {
        task: "embeddings",
        provider: "openrouter",
        model: "m1",
        caseId: "c1",
        priceCeilingUsd: 0.4,
        maxRetries: 1,
      },
    ]
    expect(() =>
      createPaidPreflight({
        maxUsd: 0.5,
        budget: "retry-cap",
        dataRoot,
        calls: retryCalls,
        log: (line) => {
          logs.push(line)
        },
      }),
    ).toThrow(BudgetExceededError)

    const outDirA = path.join(dir, "out-a")
    const outDirB = path.join(dir, "out-b")
    const oneCall: readonly PlannedCall[] = [
      {
        task: "embeddings",
        provider: "openrouter",
        model: "m1",
        caseId: "c1",
        priceCeilingUsd: 0.3,
        maxRetries: 0,
      },
    ]
    const planLogs: string[] = []
    const guard1 = createPaidPreflight({
      maxUsd: 0.5,
      budget: "restart-cap",
      dataRoot,
      calls: oneCall,
      log: (line) => planLogs.push(line),
    })
    expect(planLogs.length).toBeGreaterThan(0)
    expect(planLogs.join("\n")).toContain("0.3000")

    await guard1.execute(oneCall[0], () => {
      transportCalls += 1
      return Promise.resolve({ value: "ok", actualCostUsd: 0.3 })
    })
    expect(transportCalls).toBe(1)
    expect(existsSync(path.join(dataRoot, "spend", "restart-cap.jsonl"))).toBe(true)
    expect(existsSync(path.join(outDirA, "spend"))).toBe(false)

    // Restart with a different output dir still sees prior spend (0.30) and blocks 0.30 > 0.20 remaining.
    expect(outDirA).not.toBe(outDirB)
    expect(() =>
      createPaidPreflight({
        maxUsd: 0.5,
        budget: "restart-cap",
        dataRoot,
        calls: oneCall,
        log: (line) => {
          logs.push(line)
        },
      }),
    ).toThrow(BudgetExceededError)
    expect(transportCalls).toBe(1)
  })
})
