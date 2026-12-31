import { describe, expect, it } from "vitest"

import { type P2bVerdict, tableMethodForVerdict } from "../../../core/application/extraction/stage2/selection"

// Cell exact match with header binding, per arm, from the same committed P2b record.
const ACCURACY = { "poppler-grid-vlm": 91.5, "vlm-only": 93.0, docling: 99.0 }

describe("eval/tables verdict", () => {
  it.each<[P2bVerdict, string, string | null]>([
    ["poppler-grid-vlm", "poppler-grid-vlm", null],
    ["vlm-only", "vlm-only", null],
    // v1 ships no Docling sidecar: the best TS method from the same record, with the verdict logged for v1.x.
    ["docling", "vlm-only", "docling"],
  ])("AC-98: stage 2 uses the table method the committed P2b verdict names (%s)", (verdict, method, logged) => {
    const choice = tableMethodForVerdict(verdict, ACCURACY)
    expect(choice.method).toBe(method)
    if (logged) expect(choice.loggedForV1x).toMatch(logged)
    else expect(choice.loggedForV1x).toBeNull()
  })

  it("AC-98: a Docling verdict ships Poppler grid when it is the better TS method", () => {
    expect(tableMethodForVerdict("docling", { ...ACCURACY, "vlm-only": 80 }).method).toBe("poppler-grid-vlm")
  })
})
