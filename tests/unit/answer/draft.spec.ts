import { z } from "zod"
import { describe, expect, it } from "vitest"

import { AnswerDraftSchema, answerDraftJsonSchema } from "../../../core/domain/answer/draft.schema"
import { FRAMING_TEMPLATE_IDS } from "../../../core/domain/answer/framing"

const REF = { documentVersionId: "dv_1", itemVersionId: "itv_1", cellId: "1:1" }
const UNIT = { kind: "currency", currency: "USD", scale: "million" }

function numericPaths(schema: unknown, at: string, out: string[]): void {
  if (schema === null || typeof schema !== "object") return
  const node = schema as Record<string, unknown>
  if (node.type === "number" || node.type === "integer") out.push(at)
  for (const [key, child] of Object.entries(node)) {
    if (Array.isArray(child)) child.forEach((c, i) => { numericPaths(c, `${at}/${key}/${String(i)}`, out) })
    else numericPaths(child, `${at}/${key}`, out)
  }
}

describe("answer draft schema", () => {
  it("AC-66: the answer schema has no numeric field outside claims; framing is accepted only as a template id from the closed set", () => {
    const variants = (answerDraftJsonSchema().properties as { sentences: { items: { oneOf: Record<string, unknown>[] } } }).sentences.items.oneOf
    const byKind = new Map(variants.map((v) => [((v.properties as Record<string, { const?: string }>).kind.const ?? ""), v]))
    expect([...byKind.keys()].toSorted()).toEqual(["coverage", "derived", "framing", "numeric", "qualitative"])

    const framingNumbers: string[] = []
    numericPaths(byKind.get("framing"), "", framingNumbers)
    expect(framingNumbers).toEqual([])
    const topLevel = answerDraftJsonSchema().properties as Record<string, unknown>
    expect(Object.keys(topLevel)).toEqual(["sentences"])

    const framing = { kind: "framing", sentenceId: "s1", templateId: FRAMING_TEMPLATE_IDS[0] }
    expect(AnswerDraftSchema.safeParse({ sentences: [framing] }).success).toBe(true)
    expect(AnswerDraftSchema.safeParse({ sentences: [{ ...framing, text: "Revenue doubled to 300." }] }).success).toBe(false)
    expect(AnswerDraftSchema.safeParse({ sentences: [{ ...framing, templateId: "free.text" }] }).success).toBe(false)
    expect(AnswerDraftSchema.safeParse({ sentences: [{ kind: "framing", sentenceId: "s1", text: "Here it is." }] }).success).toBe(false)

    const numeric = { kind: "numeric", sentenceId: "s2", entity: "Alpha", metric: "revenue", period: "2025", unit: UNIT, value: 108.4, hedged: false, ref: REF }
    expect(AnswerDraftSchema.safeParse({ sentences: [numeric] }).success).toBe(true)
    expect(AnswerDraftSchema.safeParse({ sentences: [numeric], total: 3 }).success).toBe(false)
    expect(AnswerDraftSchema.safeParse({ sentences: [{ ...numeric, note: 7 }] }).success).toBe(false)
    expect(() => z.parse(AnswerDraftSchema, { sentences: [{ ...numeric, value: Number.NaN }] })).toThrow()
  })
})
