import { expect, it } from "vitest"
import { resolveGoldRef } from "../../../eval/gold/refs"

it("AC-72: a durable gold ref fails when the item at its page and ordinal changes identity", () => {
  const ref = { docSha256: "a".repeat(64), page: 1, regionOrdinal: 0, titleFingerprint: "net revenue" }
  const item = { ...ref, title: "Net Revenue", id: "item-a" }
  expect(resolveGoldRef(ref, [item])).toBe("item-a")
  for (const changed of [{ title: "Net income" }, { page: 2 }, { docSha256: "b".repeat(64) }, { regionOrdinal: 1 }]) {
    expect(() => resolveGoldRef(ref, [{ ...item, ...changed }])).toThrow(/gold ref/i)
  }
  expect(() => resolveGoldRef({ ...ref, page: 0 }, [item])).toThrow()
})
