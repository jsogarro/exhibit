import { describe, expect, it } from "vitest"

import { detectMode, resolveQueryMode } from "../../../../ui/search/detect-mode"

describe("detectMode (MVP keyword-only)", () => {
  it("detectMode: question-shaped inputs and trailing ? stay keyword search in MVP", () => {
    const cases: readonly string[] = [
      "how did household debt change",
      "How much rose in 2024",
      "what happened to CRE loans",
      "what's the latest delinquency rate",
      "why did charge-offs rise",
      "which banks hold the most office loans",
      "when did spreads peak",
      "who reported the largest decline",
      "where is credit growth fastest",
      "Is household leverage rising",
      "are consumer delinquencies elevated",
      "does capital adequacy exceed 12%",
      "did inflation slow in Nov 2025",
      "do banks expect tighter standards",
      "can you summarize credit risk",
      "compare Fed FSR Nov 2024 and Nov 2025",
      "household debt?",
      "  household debt?  ",
      "isotope",
      "household debt",
      "Fed FSR Nov 2025",
      "comparison of bank loans",
      "island economies",
      "",
    ]

    for (const input of cases) {
      expect(detectMode(input), `input: "${input}"`).toBe("search")
      expect(resolveQueryMode(input, null), `resolve null: "${input}"`).toBe("search")
      expect(resolveQueryMode(input, "ask"), `resolve ask: "${input}"`).toBe("search")
    }
  })
})
