import { describe, expect, it } from "vitest"

import { interpolatedEligibility, verifyDraft } from "../../../core/domain/answer/verifier"
import { item, numeric, pack, value } from "./packs"

const NOT_ELIGIBLE = { interpolatedEligible: false }
const verdictOf = (claim: ReturnType<typeof numeric>, p: ReturnType<typeof pack>, opts = NOT_ELIGIBLE) =>
  verifyDraft({ sentences: [claim] }, p, opts).sentences[0].verdict

describe("verifier binding", () => {
  it(`AC-67: "2024 revenue = 108.4" against a 2025 cell fails binding_period; another company's cell fails binding_entity; +100 against (100) fails`, () => {
    const p2025 = pack([item([value({ id: "1:1", period: "2025" })])])
    expect(verdictOf(numeric({ period: "2024" }), p2025)).toEqual({ ok: false, reason: "binding_period" })
    expect(verdictOf(numeric(), p2025)).toMatchObject({ ok: true })

    const beta = pack([item([value({ id: "1:1", headers: ["Beta Bank", "Revenue"] })], { documentEntities: ["Gamma Research"] })])
    expect(verdictOf(numeric(), beta)).toEqual({ ok: false, reason: "binding_entity" })

    const neg = pack([item([value({ id: "1:1", value: -100, scale: 1, unitKind: "number", currency: null })])])
    const plus100 = numeric({ value: 100, unit: { kind: "number", scale: "one" } })
    expect(verdictOf(plus100, neg)).toEqual({ ok: false, reason: "sign" })
    expect(verdictOf({ ...plus100, value: -100 }, neg)).toMatchObject({ ok: true })

    const unknownRef = numeric({ ref: { documentVersionId: "dv_a", itemVersionId: "itv_zzz", cellId: "1:1" } })
    expect(verdictOf(unknownRef, p2025)).toEqual({ ok: false, reason: "ref_unknown" })
    const notEntitled = pack([item([value({ id: "1:1" })], { entitled: false })])
    expect(verdictOf(numeric(), notEntitled)).toEqual({ ok: false, reason: "not_entitled" })
    expect(verdictOf(numeric({ metric: "headcount" }), p2025)).toEqual({ ok: false, reason: "binding_metric" })
    expect(verdictOf(numeric({ unit: { kind: "percent", scale: "one" } }), p2025)).toEqual({ ok: false, reason: "binding_unit" })

    const twin = pack([item([value({ id: "1:1" }), value({ id: "2:1", value: 99.1 })])])
    expect(verdictOf(numeric(), twin)).toEqual({ ok: false, reason: "ambiguous_binding" })
  })

  it("AC-67: $108.4M passes against 108.4 millions and fails against thousands", () => {
    expect(verdictOf(numeric(), pack([item([value({ id: "1:1", value: 108.4, scale: 1e6 })])]))).toMatchObject({ ok: true })
    expect(verdictOf(numeric(), pack([item([value({ id: "1:1", value: 0.1084, scale: 1e9 })])]))).toMatchObject({ ok: true })
    expect(verdictOf(numeric(), pack([item([value({ id: "1:1", value: 108.4, scale: 1e3 })])]))).toEqual({ ok: false, reason: "value" })
    expect(verdictOf(numeric({ value: 108 }), pack([item([value({ id: "1:1" })])]))).toEqual({ ok: false, reason: "value" })
    expect(verdictOf(numeric({ value: 108, hedged: true }), pack([item([value({ id: "1:1" })])]))).toMatchObject({ ok: true, estimated: false })

    const pct = pack([item([value({ id: "1:1", value: 2.5, scale: 1, unitKind: "percent", currency: null, headers: ["Rate"] })])])
    const bp = numeric({ metric: "rate", unit: { kind: "bp", scale: "one" }, value: 250 })
    expect(verdictOf(bp, pct)).toMatchObject({ ok: true })
  })

  it("AC-67: an exact claim on an interpolated point fails; a hedged claim within tolerance passes with the estimated marker when gates.json marks interpolated pass for the loaded tableVersion, and is withheld ineligible_estimate by default", () => {
    // tolerance = max(error_abs 0.5, 1 % of axis span 200) = 2 (in millions)
    const obs = value({ id: "o1", value: 100, status: "interpolated", errorAbs: 0.5, axisSpan: 200 })
    const p = pack([item([obs])])
    const ref = { documentVersionId: "dv_a", itemVersionId: "itv_a", observationId: "o1" }
    const eligible = { interpolatedEligible: true }

    expect(verdictOf(numeric({ ref, value: 100 }), p, eligible)).toEqual({ ok: false, reason: "exact_on_estimate" })
    expect(verdictOf(numeric({ ref, value: 102, hedged: true }), p, eligible)).toMatchObject({ ok: true, estimated: true })
    expect(verdictOf(numeric({ ref, value: 103, hedged: true }), p, eligible)).toEqual({ ok: false, reason: "value" })
    expect(verdictOf(numeric({ ref, value: 102, hedged: true }), p)).toEqual({ ok: false, reason: "ineligible_estimate" })
    const noBound = pack([item([{ ...obs, errorAbs: null }])])
    expect(verdictOf(numeric({ ref, value: 100.5, hedged: true }), noBound, eligible)).toEqual({ ok: false, reason: "ineligible_estimate" })

    const version = "a".repeat(64)
    expect(interpolatedEligibility({ interpolated: "pass", tableVersion: version }, version)).toBe(true)
    expect(interpolatedEligibility({ interpolated: "pass", tableVersion: "b".repeat(64) }, version)).toBe(false)
    expect(interpolatedEligibility({ interpolated: "pass" }, version)).toBe(false)
    expect(interpolatedEligibility({ interpolated: "fail", tableVersion: version }, version)).toBe(false)
    expect(interpolatedEligibility(undefined, version)).toBe(false)
  })
})
