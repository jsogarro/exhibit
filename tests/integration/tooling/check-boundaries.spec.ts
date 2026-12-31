import { describe, expect, it } from "vitest"

import { checkBoundaries } from "../../../scripts/check-boundaries"

const ROOT = process.cwd()

describe("check:boundaries", () => {
  it("AC-2: the real tree passes", { timeout: 60_000 }, () => {
    const violations = checkBoundaries(ROOT)
    expect(violations).toEqual([])
  })
})
