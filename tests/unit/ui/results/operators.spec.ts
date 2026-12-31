import { describe, expect, it } from "vitest"

import { parseOperators } from "../../../../ui/results/operators"

describe("operators", () => {
  it("operators: kind words and years become filters and leave q; publisher words stay", () => {
    expect(parseOperators("household debt table 2024")).toEqual({
      q: "household debt",
      kind: "table",
      from: "2024-01",
      to: "2024-12",
    })
    expect(parseOperators("charts household debt")).toEqual({ q: "household debt", kind: "chart" })
    expect(parseOperators("credit 2019-2021")).toEqual({ q: "credit", from: "2019-01", to: "2021-12" })
    expect(parseOperators("fsr")).toEqual({ q: "fsr" })
    expect(parseOperators("fsr 1989")).toEqual({ q: "fsr 1989" })
    expect(parseOperators("rates 2100")).toEqual({ q: "rates 2100" })
    expect(parseOperators("rates 1990")).toEqual({ q: "rates", from: "1990-01", to: "1990-12" })
    expect(parseOperators("rates 2099")).toEqual({ q: "rates", from: "2099-01", to: "2099-12" })
    expect(parseOperators("2021-2019 credit")).toEqual({ q: "2021-2019 credit" })
    expect(parseOperators("TABLES")).toEqual({ q: "", kind: "table" })
  })
})
