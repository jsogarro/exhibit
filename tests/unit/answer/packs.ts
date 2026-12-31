import type { NumericClaim, Unit } from "../../../core/domain/answer/draft.schema"
import type { EvidenceItem, EvidencePack, EvidenceValue } from "../../../core/domain/answer/verifier"

export const USD_M: Unit = { kind: "currency", currency: "USD", scale: "million" }

export function value(overrides: Partial<EvidenceValue> & Pick<EvidenceValue, "id">): EvidenceValue {
  return {
    value: 108.4, scale: 1e6, unitKind: "currency", currency: "USD", status: "labelled",
    errorAbs: null, axisSpan: null, headers: ["Revenue"], period: "2025",
    ...overrides,
  }
}

export function item(values: readonly EvidenceValue[], overrides: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    itemVersionId: "itv_a", documentVersionId: "dv_a", documentId: "doc_a", entitled: true, suspect: false,
    sourceDeleted: false, title: "Segment revenue", documentEntities: ["Alpha Corp"], cropUrl: "/v1/items/itm_a/crop",
    values, ...overrides,
  }
}

export function pack(items: readonly EvidenceItem[]): EvidencePack {
  return { items, coverage: { requested: ["Alpha Corp 2025"], found: ["Alpha Corp 2025"], missing: [], inaccessible: 0, excludedSuspect: [] } }
}

export function numeric(overrides: Partial<NumericClaim> = {}): NumericClaim {
  return {
    kind: "numeric", sentenceId: "s1", entity: "Alpha Corp", metric: "revenue", period: "2025",
    unit: USD_M, value: 108.4, hedged: false,
    ref: { documentVersionId: "dv_a", itemVersionId: "itv_a", cellId: "1:1" },
    ...overrides,
  }
}
