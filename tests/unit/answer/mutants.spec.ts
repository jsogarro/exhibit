import { describe, expect, it } from "vitest"

import { verifyDraft } from "../../../core/domain/answer/verifier"
import { generateMutants, loadGoldPacks, MUTANT_KINDS } from "../../fixtures/evidence-packs/generate-mutants"

const OPTS = { interpolatedEligible: false }

describe("gold evidence pack mutants", () => {
  it("AC-68: every auto-generated mutant of every gold evidence pack is rejected", () => {
    const golds = loadGoldPacks()
    expect(golds.length).toBeGreaterThanOrEqual(2)
    let total = 0
    const survivors: string[] = []
    for (const gold of golds) {
      // Positive control: the gold draft verifies in full on the clean pack.
      const clean = verifyDraft(gold.draft, gold.pack, OPTS)
      expect(clean.sentences.every((s) => s.verdict.ok)).toBe(true)
      for (const m of generateMutants(gold)) {
        total += 1
        const verdict = verifyDraft(gold.draft, m.pack, OPTS).sentences.find((s) => s.sentence.sentenceId === m.sentenceId)?.verdict
        if (verdict?.ok !== false) survivors.push(m.id)
      }
    }
    const claims = golds.flatMap((g) => g.draft.sentences.filter((s) => s.kind === "numeric"))
    expect(total).toBe(claims.length * MUTANT_KINDS.length)
    expect(survivors).toEqual([])
  })
})
