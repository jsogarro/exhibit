import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { loadRuleTableFromFs } from "../../../core/adapters/rule-table-fs/load"

describe("shipped rule table catalog consistency", () => {
  it("loads the refreshed 2026-12-26 table where every row model, fallback, and provider order matches the bundled catalog", () => {
    const table = loadRuleTableFromFs(path.join(process.cwd(), "config"))
    expect(table.date).toBe("2026-12-26")

    const retiredModels = new Set(["google/gemini-2.5-flash", "anthropic/claude-sonnet-4"])

    for (const row of table.rules) {
      const rowModels = [row.model, ...row.fallbacks]
      const unionProviders = new Set<string>()

      for (const modelId of rowModels) {
        expect(retiredModels.has(modelId), `${row.id} still references retired model ${modelId}`).toBe(false)
        const entry = table.catalogById.get(modelId)
        expect(entry, `${row.id} model ${modelId} missing from catalog`).toBeDefined()
        expect(table.pricesById.has(modelId), `${row.id} model ${modelId} missing from prices`).toBe(true)

        const modelProviders = entry?.providers ?? []
        for (const p of modelProviders) unionProviders.add(p)

        // Every model (primary and fallback) must be served by at least one provider in row.provider.order
        const routable = row.provider.order.some((p) => modelProviders.includes(p))
        expect(
          routable,
          `${row.id} model ${modelId} has no live provider in order [${row.provider.order.join(", ")}] (catalog: [${modelProviders.join(", ")}])`,
        ).toBe(true)
      }

      // Every provider listed in row.provider.order must exist for at least one model in the row
      for (const provider of row.provider.order) {
        expect(
          unionProviders.has(provider),
          `${row.id} provider "${provider}" is not served by any model in [${rowModels.join(", ")}]`,
        ).toBe(true)
      }
    }

    const detect = table.rules.find((r) => r.id === "extract-page-detect-v1")
    expect(detect?.model).toBe("google/gemini-2.5-flash-lite")
    expect(detect?.provider.order).toEqual(["Google AI Studio", "Google"])
    expect(detect?.fallbacks).toEqual(["google/gemini-3.1-flash-lite"])
  })
})
