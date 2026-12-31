import { describe, expect, it } from "vitest"

import { AXE_TAGS } from "../../../../tests/ui/harness/axe"

describe("harness axe tags", () => {
  it("harness: the axe tag list equals wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa and best-practice", () => {
    expect([...AXE_TAGS]).toEqual([
      "wcag2a",
      "wcag2aa",
      "wcag21a",
      "wcag21aa",
      "wcag22aa",
      "best-practice",
    ])
  })
})
