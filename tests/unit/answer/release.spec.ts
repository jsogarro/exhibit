import { describe, expect, it } from "vitest"

import type { CoverageClaim } from "../../../core/domain/answer/draft.schema"
import { answerText, formatValue, releaseAnswer } from "../../../core/domain/answer/release"
import { USER_STRINGS, withheldLine } from "../../../core/domain/answer/strings"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import { item, numeric, pack, value } from "./packs"

const P = pack([item([value({ id: "1:1" }), value({ id: "1:2", period: "2024", value: 99.1 })])])
const WRONG = "WRONG-VALUE-SENTENCE"

describe("release", () => {
  it("renders verified changes and comparisons with both source references and a withheld count", () => {
    const current = numeric()
    const previous = numeric({ sentenceId: "previous", period: "2024", value: 99.1, ref: { ...current.ref, cellId: "1:2" } })
    const inputs = [previous.ref, current.ref]
    const verified = verifyDraft({ sentences: [
      previous, current,
      { kind: "derived", sentenceId: "change", op: "diff", inputs, unit: current.unit, value: 9.3, hedged: false },
      { kind: "qualitative", sentenceId: "trend", relation: "rose", subject: current.ref, object: [previous.ref] },
      numeric({ sentenceId: "missing", ref: { ...current.ref, cellId: "missing" } }),
    ] }, P, { interpolatedEligible: false })
    const answer = releaseAnswer({ askId: "ask_1", verified, question: "Revenue?", coverage: P.coverage })
    expect(answer.sentences.slice(2)).toEqual([
      { id: "change", text: "Change, Alpha Corp revenue, 2024; Alpha Corp revenue, 2025: $9.3 million.", refs: inputs, estimated: false },
      { id: "trend", text: "Alpha Corp revenue, 2025 rose from Alpha Corp revenue, 2024.", refs: [current.ref, previous.ref], estimated: false },
    ])
    expect(answerText(answer)).toMatch(/1 statement did not match the extracted data\.$/)
    expect(answer.withheld.byReason.no_evidence).toBe(1)
  })

  it("formats negative estimates and preserves currency codes without a dedicated symbol", () => {
    expect(formatValue(-4.2, { kind: "currency", currency: "CAD", scale: "one" }, true)).toBe("about -CAD 4.2")
    expect(formatValue(25, { kind: "bp", scale: "one" }, false)).toBe("25 bp")
    expect(formatValue(2, { kind: "percent", scale: "one" }, false)).toBe("2%")
  })
  it("AC-69: numeric sentences are verified independently when draft ids repeat", () => {
    const verified = verifyDraft({ sentences: [numeric({ value: 17 }), numeric()] }, P, { interpolatedEligible: false })
    const released = releaseAnswer({ askId: "ask_1", verified, question: "q", coverage: P.coverage })
    expect(released.withheld.byReason.mismatch).toBe(1)
    expect(released.sentences.map((sentence) => sentence.text)).toEqual(["Alpha Corp revenue, 2025: $108.4 million."])
  })

  it("AC-69: the released answer has only verified sentences and a withheld count by reason, never withheld text", () => {
    const sentences = [
      { kind: "framing" as const, sentenceId: "f1", templateId: "intro.found" as const },
      numeric({ sentenceId: "ok" }),
      numeric({ sentenceId: "bad-value", entity: WRONG, value: 999 }),
      numeric({ sentenceId: "bad-period", period: "2023" }),
      numeric({ sentenceId: "gone", ref: { documentVersionId: "dv_a", itemVersionId: "itv_missing", cellId: "1:1" } }),
    ]
    const verified = verifyDraft({ sentences }, P, { interpolatedEligible: false })
    const released = releaseAnswer({ askId: "ask_1", verified, question: "q", coverage: P.coverage })

    expect(released.sentences.map((s) => s.id)).toEqual(["f1", "ok"])
    expect(released.sentences[1]).toMatchObject({ refs: [{ itemVersionId: "itv_a", cellId: "1:1" }], estimated: false })
    expect(released.sentences[1].text).toContain("$108.4 million")
    expect(released.withheld).toEqual({ count: 3, byReason: { no_evidence: 1, ambiguous_binding: 0, mismatch: 2, source_deleted: 0, ineligible_estimate: 0 } })
    expect(JSON.stringify(released)).not.toContain(WRONG)
    expect(JSON.stringify(released)).not.toContain("999")
    expect(released.state).toBe("answered")
    expect(withheldLine(released.withheld)).toBe("3 statements did not match the extracted data")
    expect(withheldLine({ count: 1 })).toBe("1 statement did not match the extracted data")
    expect(USER_STRINGS.released).toBe("matches the extracted data")
    expect(Object.values(USER_STRINGS).join(" ")).not.toMatch(/\bverified\b|does not disclose/i)

    const cov: CoverageClaim = { kind: "coverage", sentenceId: "c1", requested: ["Alpha Corp 2025"], found: ["Alpha Corp 2025"], missing: [], inaccessible: 0 }
    const withCov = releaseAnswer({ askId: "ask_1", verified: verifyDraft({ sentences: [numeric(), cov] }, P, { interpolatedEligible: false }), question: "q", coverage: P.coverage })
    expect(withCov.sentences.map((s) => s.id)).toEqual(["s1", "c1"])
    const badCov = releaseAnswer({ askId: "ask_1", verified: verifyDraft({ sentences: [numeric(), { ...cov, inaccessible: 2 }] }, P, { interpolatedEligible: false }), question: "q", coverage: P.coverage })
    expect(badCov.withheld.byReason.mismatch).toBe(1)

    const capped = releaseAnswer({ askId: "ask_1", verified, question: "q", coverage: P.coverage, capReached: "model_calls" })
    expect(capped).toMatchObject({ state: "partial", capReached: "model_calls" })
    const none = releaseAnswer({ askId: "ask_1", verified: verifyDraft({ sentences: [] }, P, { interpolatedEligible: false }), question: "q", coverage: P.coverage, capReached: "retries" })
    expect(none.state).toBe("abstained")
  })
})
