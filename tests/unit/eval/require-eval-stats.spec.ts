import { expect, it, vi } from "vitest"
import { requireEvalStats } from "../../helpers/require-eval-stats"

it("AC-72: required statistics resolve the bundled TypeScript CLI or the configured override", () => {
  expect(requireEvalStats(undefined, { env: { REQUIRE_EVAL_STATS: "1" } })).toBe("eval/stats/cli.ts")
  const env = { EVAL_STATS_SCRIPT: "alternate.ts", REQUIRE_EVAL_STATS: "1" }
  expect(requireEvalStats(undefined, { env, fileExists: file => file === "alternate.ts" })).toBe("alternate.ts")
  expect(() => requireEvalStats(undefined, { env, fileExists: () => false })).toThrow(/alternate.ts/)
})

it("AC-72: an optional missing statistics CLI warns and skips the test", () => {
  const warn = vi.spyOn(console, "warn")
  const skip = vi.fn()
  try {
    const env = { EVAL_STATS_SCRIPT: "missing.ts" }
    expect(requireEvalStats({ skip }, { env, fileExists: () => false })).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing.ts"))
    expect(skip).toHaveBeenCalledWith(expect.stringContaining("missing.ts"))
  } finally {
    warn.mockRestore()
  }
})
