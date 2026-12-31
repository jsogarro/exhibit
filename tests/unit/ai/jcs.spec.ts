import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { nodeHasher } from "../../../core/adapters/hash"
import { canonicalizeJcs, computeRowVersion, computeTableVersion } from "../../../core/domain/ai/jcs"

describe("RFC 8785 JCS and rule-table hashing", () => {
  it("AC-138: [r7#15] two tables differing only in key order or number spelling share a tableVersion; the run summary field is tableVersion", () => {
    // Key order differences
    const rowA = {
      id: "r1",
      task: "extract.page.detect",
      model: "google/gemini-2.5-flash-lite",
      fallbacks: ["google/gemini-2.5-flash"],
      costCeilingUsd: 0.01,
      params: { temperature: 0, maxOutputTokens: 1000 },
      provider: { order: ["Google"], allowFallbacks: false, dataCollection: "deny" },
      when: { maxImages: 1, tokensBelow: 100000 },
      validated: false,
      candidate: true,
      measure: true,
      gate: { id: "g1", run: "run-1", result: "pass" },
    }
    const rowB = {
      when: { tokensBelow: 1e5, maxImages: 1.0 },
      provider: { dataCollection: "deny", allowFallbacks: false, order: ["Google"] },
      params: { maxOutputTokens: 1e3, temperature: -0 },
      costCeilingUsd: 1e-2,
      fallbacks: ["google/gemini-2.5-flash"],
      model: "google/gemini-2.5-flash-lite",
      task: "extract.page.detect",
      id: "r1",
      validated: false,
      // candidate, measure, gate omitted in shipped table
    }

    // Same tableVersion and rowVersion despite reordered keys, number spelling, and harness-only fields
    expect(computeRowVersion(rowA, nodeHasher)).toBe(computeRowVersion(rowB, nodeHasher))
    expect(computeTableVersion([rowA], nodeHasher)).toBe(computeTableVersion([rowB], nodeHasher))

    // Changing row order changes tableVersion
    const rowC = { ...rowB, id: "r2" }
    expect(computeTableVersion([rowB, rowC], nodeHasher)).not.toBe(
      computeTableVersion([rowC, rowB], nodeHasher),
    )

    // RFC 8785 number and value edge cases
    expect(canonicalizeJcs(-0)).toBe("0")
    expect(canonicalizeJcs(1e21)).toBe("1e+21")
    expect(canonicalizeJcs(0.1 + 0.2)).toBe("0.30000000000000004")
    expect(canonicalizeJcs([null, undefined, true, false])).toBe("[null,null,true,false]")
    expect(() => canonicalizeJcs(Number.NaN)).toThrow(TypeError)
    expect(() => canonicalizeJcs(Number.POSITIVE_INFINITY)).toThrow(TypeError)
    expect(() => canonicalizeJcs(Symbol("unsupported"))).toThrow(TypeError)

    // RFC 8785 UTF-16 code unit ordering vs Unicode code point ordering:
    // U+10000 (UTF-16 0xD800 0xDC00) MUST sort BEFORE U+E000 (UTF-16 0xE000),
    // whereas code-point sorting puts U+E000 (0xE000) before U+10000 (0x10000).
    const utf16Obj = { "\uE000": 1, "\u{10000}": 2 }
    expect(canonicalizeJcs(utf16Obj)).toBe('{"\u{10000}":2,"\uE000":1}')

    // Uses injected hasher
    let hashCalls = 0
    const spyHasher = {
      sha256(input: string | Uint8Array): string {
        hashCalls += 1
        return nodeHasher.sha256(input)
      },
    }
    const ver = computeTableVersion([rowA], spyHasher)
    expect(ver).toMatch(/^[0-9a-f]{64}$/)
    expect(hashCalls).toBe(1)

    // Run summary schema names the field tableVersion
    const schema = JSON.parse(
      readFileSync(path.join(process.cwd(), "eval/runs/run-summary.schema.json"), "utf8"),
    ) as { readonly required: readonly string[]; readonly properties: Record<string, unknown> }
    expect(schema.required).toContain("tableVersion")
    expect("tableVersion" in schema.properties).toBe(true)
  })
})
