import { describe, expect, it } from "vitest"

import { evaluateTestDiff, type DiffEntry } from "../../../scripts/check-test-diff"

describe("check:test-diff", () => {
  it("tooling: a wave diff touching production paths without a test diff fails, except the named exceptions", () => {
    const prodOnly: readonly DiffEntry[] = [{ status: "M", path: "core/domain/stats.ts" }]
    expect(evaluateTestDiff(prodOnly).ok).toBe(false)

    const prodWithTest: readonly DiffEntry[] = [
      { status: "M", path: "core/domain/stats.ts" },
      { status: "M", path: "tests/unit/stats/stats.spec.ts" },
    ]
    expect(evaluateTestDiff(prodWithTest).ok).toBe(true)

    const configException: readonly DiffEntry[] = [
      { status: "M", path: "package.json" },
      { status: "M", path: "package-lock.json" },
      { status: "M", path: "tsconfig.json" },
      { status: "M", path: "criteria.milestones.json" },
      { status: "M", path: ".env.example" },
    ]
    expect(evaluateTestDiff(configException).ok).toBe(true)

    const docsException: readonly DiffEntry[] = [
      { status: "M", path: "README.md" },
      { status: "A", path: "LICENSE" },
      { status: "A", path: "NOTICE" },
      { status: "A", path: "SECURITY.md" },
    ]
    expect(evaluateTestDiff(docsException).ok).toBe(true)

    const generatedException: readonly DiffEntry[] = [
      { status: "M", path: "THIRD_PARTY_LICENSES" },
      { status: "M", path: "tests/contract/openapi.snapshot.json" },
      { status: "M", path: "migrations/frozen.json" },
    ]
    expect(evaluateTestDiff(generatedException).ok).toBe(true)

    const deletionException: readonly DiffEntry[] = [
      { status: "D", path: "lib/legacy.ts" },
      { status: "D", path: "tests/legacy.spec.ts" },
    ]
    expect(evaluateTestDiff(deletionException).ok).toBe(true)
  })
})
