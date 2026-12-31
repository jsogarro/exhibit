import { describe, expect, it } from "vitest"

import { renderQuestionPhrase, sanitizeQuestionPhrase, QUESTION_LEAD } from "../../../core/domain/answer/question-phrase"
import { releaseAnswer } from "../../../core/domain/answer/release"
import { verifyDraft, type EvidencePack } from "../../../core/domain/answer/verifier"

const EMPTY_PACK: EvidencePack = { items: [], coverage: { requested: [], found: [], missing: [], inaccessible: 0, excludedSuspect: [] } }

describe("question phrase", () => {
  it("AC-66: a question_phrase is cut to 120 characters, stripped of the §9.4 quote and invisible set, rendered only inside quotes after the fixed lead, and carries no Ref", () => {
    const planted = [`say "hi"`, "it’s “curly” «x»", "line\nbreak", "a\u202Eb", "zero\u200Bwidth", "back`tick 'one'", "low\u201Aand\u201Ehigh", "line\u2028sep\u2029para"]
    for (const q of planted) {
      const phrase = sanitizeQuestionPhrase(q)
      expect(phrase).not.toMatch(/["'`\u201A\u201E\p{Pi}\p{Pf}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    }
    expect(sanitizeQuestionPhrase("a\u202Eb")).toBe("ab")
    expect(sanitizeQuestionPhrase("(keep) parentheses")).toBe("(keep) parentheses")
    expect(sanitizeQuestionPhrase("x".repeat(300))).toHaveLength(120)
    expect(renderQuestionPhrase("what about “Q4”?")).toBe(`${QUESTION_LEAD} "what about Q4?"`)

    const draft = { sentences: [{ kind: "framing" as const, sentenceId: "s1", templateId: "intro.question" as const }] }
    const released = releaseAnswer({
      askId: "ask_1",
      verified: verifyDraft(draft, EMPTY_PACK, { interpolatedEligible: false }),
      question: "revenue rose 300 %",
      coverage: EMPTY_PACK.coverage,
    })
    expect(released.sentences).toHaveLength(1)
    expect(released.sentences[0]).toMatchObject({ refs: [], estimated: false, text: `${QUESTION_LEAD} "revenue rose 300 %"` })
    expect(released.sentences.filter((s) => s.refs.length > 0)).toEqual([])
    expect(released.state).toBe("abstained")
    expect(released.withheld.count).toBe(0)
  })
})
