import { describe, expect, it } from "vitest"

import { AnswerDraftSchema } from "../../../core/domain/answer/draft.schema"
import { createFramingRegistry, FRAMING_TEMPLATES, renderFraming } from "../../../core/domain/answer/framing"
import { lintTemplateText } from "../../../core/domain/answer/template-lint"

const WORD_FORMS = ["remained flat", "the sharpest decline", "doubled", "outpaced"] as const

describe("framing template lint", () => {
  it("AC-66: registering a template whose static text contains a digit, an entity-metric pair, a comparative or a trend word fails; {count} renders digits and is accepted", () => {
    const registry = createFramingRegistry()
    expect(() => { registry.register({ id: "t.digit", text: "Here are 3 results." }) }).toThrow(/digit/)
    expect(() => { registry.register({ id: "t.pair", text: "Here is what Acme revenue shows." }) }).toThrow(/entity-metric/)
    expect(() => { registry.register({ id: "t.comp", text: "Growth was higher than expected." }) }).toThrow(/comparative|trend/)
    expect(() => { registry.register({ id: "t.trend", text: "Sales rose across the reports." }) }).toThrow(/trend/)

    registry.register({ id: "t.count", text: "Results come from {count} sources." })
    expect(renderFraming(registry.get("t.count"), { count: 12, questionPhrase: "" })).toBe("Results come from 12 sources.")

    let rejected = 0
    for (const phrase of WORD_FORMS) {
      if (lintTemplateText(`The figures ${phrase} here.`).length > 0) rejected += 1
      const draft = { sentences: [{ kind: "framing", sentenceId: "s1", templateId: "intro.found", text: `Revenue ${phrase}.` }] }
      if (!AnswerDraftSchema.safeParse(draft).success) rejected += 1
    }
    expect(rejected).toBe(WORD_FORMS.length * 2)

    for (const t of FRAMING_TEMPLATES) expect(lintTemplateText(t.text)).toEqual([])
  })
})
