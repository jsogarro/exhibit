import { describe, expect, it } from "vitest"

import type { DerivedClaim, QualitativeClaim } from "../../../core/domain/answer/draft.schema"
import { verifyDraft } from "../../../core/domain/answer/verifier"
import { item, numeric, pack, value } from "./packs"

const ref = (cellId: string) => ({ documentVersionId: "dv_a", itemVersionId: "itv_a", cellId })
const OPTS = { interpolatedEligible: false }

const P = pack([item([
  value({ id: "1:1", value: 100, period: "2024" }),
  value({ id: "1:2", value: 108.4, period: "2025" }),
  value({ id: "2:1", value: 12.5, scale: 1, unitKind: "percent", currency: null, headers: ["Margin"], period: "2025" }),
])])

const base = [
  numeric({ sentenceId: "n1", period: "2024", value: 100, ref: ref("1:1") }),
  numeric({ sentenceId: "n2", period: "2025", value: 108.4, ref: ref("1:2") }),
  numeric({ sentenceId: "n3", metric: "margin", unit: { kind: "percent", scale: "one" }, value: 12.5, ref: ref("2:1") }),
]

function derived(overrides: Partial<DerivedClaim>): DerivedClaim {
  return { kind: "derived", sentenceId: "d1", op: "pct_change", inputs: [ref("1:1"), ref("1:2")], value: 8.4, unit: { kind: "percent", scale: "one" }, hedged: false, ...overrides }
}

const q = (relation: QualitativeClaim["relation"], subject: string, object: string): QualitativeClaim =>
  ({ kind: "qualitative", sentenceId: "q1", relation, subject: ref(subject), object: [ref(object)] })

const verdictOfLast = (sentences: readonly unknown[], p = P) =>
  verifyDraft({ sentences: sentences as never }, p, OPTS).sentences.at(-1)?.verdict

describe("derived claims", () => {
  it("AC-68: a ratio with a zero denominator has no finite verified value", () => {
    const zero = pack([item([value({ id: "1:1", value: 0, period: "2024" }), value({ id: "1:2" })])])
    const ratio = derived({ op: "ratio", inputs: [ref("1:2"), ref("1:1")], unit: { kind: "number", scale: "one" } })
    expect(verdictOfLast([{ ...base[0], value: 0 }, base[1], ratio], zero)).toEqual({ ok: false, reason: "derived_value" })
  })

  it("AC-68: a wrong percent change, a diff across incompatible units and a claim with one unverified input are rejected", () => {
    expect(verdictOfLast([...base, derived({})])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ value: 9.4 })])).toEqual({ ok: false, reason: "derived_value" })

    const usdMinusPct = derived({ op: "diff", inputs: [ref("1:2"), ref("2:1")], value: 95.9, unit: { kind: "currency", currency: "USD", scale: "million" } })
    expect(verdictOfLast([...base, usdMinusPct])).toEqual({ ok: false, reason: "derived_units" })

    const wrongInput = numeric({ sentenceId: "n2", period: "2025", value: 109, ref: ref("1:2") })
    expect(verdictOfLast([base[0], wrongInput, derived({})])).toEqual({ ok: false, reason: "input_unverified" })
    expect(verdictOfLast([base[0], derived({})])).toEqual({ ok: false, reason: "input_unverified" })

    expect(verdictOfLast([...base, derived({ op: "diff", value: 8.4, unit: { kind: "currency", currency: "USD", scale: "million" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "sum", value: 208.4, unit: { kind: "currency", currency: "USD", scale: "million" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "mean", value: 104.2, unit: { kind: "currency", currency: "USD", scale: "million" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "max", value: 108.4, unit: { kind: "currency", currency: "USD", scale: "million" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "min", value: 100, unit: { kind: "currency", currency: "USD", scale: "million" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "ratio", inputs: [ref("1:2"), ref("1:1")], value: 1.084, unit: { kind: "number", scale: "one" } })])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, derived({ op: "ratio", inputs: [ref("1:2"), ref("1:1")], value: 1.084 })])).toEqual({ ok: false, reason: "derived_units" })
  })

  it("AC-68: qualitative relations are recomputed from the cited values", () => {
    expect(verdictOfLast([...base, q("rose", "1:2", "1:1")])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, q("fell", "1:2", "1:1")])).toEqual({ ok: false, reason: "relation" })
    expect(verdictOfLast([...base, q("above", "1:2", "1:1")])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, q("below", "1:2", "1:1")])).toEqual({ ok: false, reason: "relation" })
    expect(verdictOfLast([...base, q("unchanged", "1:2", "1:1")])).toEqual({ ok: false, reason: "relation" })
    expect(verdictOfLast([...base, q("largest", "1:2", "1:1")])).toMatchObject({ ok: true })
    expect(verdictOfLast([...base, q("smallest", "1:2", "1:1")])).toEqual({ ok: false, reason: "relation" })
    expect(verdictOfLast([...base, q("rose", "1:1", "1:2")])).toEqual({ ok: false, reason: "relation" })
    expect(verdictOfLast([...base, q("above", "1:2", "2:1")])).toEqual({ ok: false, reason: "derived_units" })
    expect(verdictOfLast([base[0], q("above", "1:2", "1:1")])).toEqual({ ok: false, reason: "input_unverified" })
    const incomplete = { ...P, coverage: { ...P.coverage, missing: ["Beta Corp 2025"] } }
    expect(verdictOfLast([...base, q("largest", "1:2", "1:1")], incomplete)).toEqual({ ok: false, reason: "relation" })
  })
})
