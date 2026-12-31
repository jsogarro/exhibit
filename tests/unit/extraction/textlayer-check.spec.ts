import { describe, expect, it } from "vitest"

import type { PageWordBox } from "../../../core/domain/extraction/stage1/tables"
import { checkInBbox } from "../../../core/domain/extraction/textlayer-check"

const word = (text: string, x: number, y: number): PageWordBox => ({ text, x, y, w: 0.04, h: 0.012 })
const ITEM = { x: 0.1, y: 0.1, w: 0.4, h: 0.3 }

describe("extraction/textlayer-check", () => {
  it("AC-61: the text-layer check searches only inside the item's bbox", () => {
    const words = [word("4.2%", 0.2, 0.2), word("(100)", 0.3, 0.25), word("17.5", 0.7, 0.8), word("$", 0.15, 0.3), word("3.2", 0.2, 0.3), word("bn", 0.25, 0.3)]
    expect(checkInBbox("4.2%", ITEM, words)).toBe("match")
    // printed on the same page, outside the item's box
    expect(checkInBbox("17.5", ITEM, words)).toBe("mismatch")
    // sign handled: (100) on the page is −100, never +100
    expect(checkInBbox("(100)", ITEM, words)).toBe("match")
    expect(checkInBbox("100", ITEM, words)).toBe("mismatch")
    expect(checkInBbox("−100", ITEM, words)).toBe("match")
    // a value split over several words on one line
    expect(checkInBbox("$ 3.2 bn", ITEM, words)).toBe("match")
    // ported (d816987:lib/ingest/check.ts:129-142): 2.1% never matches inside 12.1%
    expect(checkInBbox("2.1%", ITEM, [word("12.1%", 0.2, 0.2)])).toBe("mismatch")
    expect(checkInBbox("4.2%", ITEM, null)).toBe("no_text_layer")
    expect(checkInBbox("4.2%", ITEM, [])).toBe("no_text_layer")
  })
})
