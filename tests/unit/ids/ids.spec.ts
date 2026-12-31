import { describe, expect, it } from "vitest"

import { createIdGen, ID_REGEX, PREFIX_TABLE_MAP, type EntropySource } from "../../../core/domain/ids"

function seededEntropy(seed: number): EntropySource {
  let state = seed >>> 0
  return {
    randomBytes(count: number): Uint8Array {
      const out = new Uint8Array(count)
      for (let i = 0; i < count; i += 1) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        out[i] = (state >>> 24) & 0xff
      }
      return out
    },
  }
}

describe("core/domain/ids", () => {
  it("AC-11: every generated id matches its prefix and the ULID alphabet", () => {
    let nowMs = 1_700_000_000_000
    const clock = { now: () => new Date(nowMs) }
    const idGen = createIdGen(clock, seededEntropy(42))

    for (const prefix of Object.keys(PREFIX_TABLE_MAP) as (keyof typeof PREFIX_TABLE_MAP)[]) {
      const id = idGen.next(prefix)
      expect(id.startsWith(`${prefix}_`)).toBe(true)
      expect(id).toMatch(ID_REGEX)
    }

    // Monotonic within the same millisecond
    const sameMsIds: string[] = []
    for (let i = 0; i < 64; i += 1) {
      sameMsIds.push(idGen.next("itm"))
    }
    for (let i = 1; i < sameMsIds.length; i += 1) {
      expect(sameMsIds[i] > sameMsIds[i - 1]).toBe(true)
    }

    // Advances cleanly when millisecond increases
    nowMs += 1
    const nextMsId = idGen.next("itm")
    expect(nextMsId > sameMsIds[sameMsIds.length - 1]).toBe(true)
    expect(nextMsId).toMatch(ID_REGEX)

    // Handles 80-bit random overflow within the same millisecond by bumping ms by 1
    const maxEntropy: EntropySource = {
      randomBytes(count: number): Uint8Array {
        return new Uint8Array(count).fill(0xff)
      },
    }
    const overflowGen = createIdGen(clock, maxEntropy)
    const firstMax = overflowGen.next("doc")
    const secondMax = overflowGen.next("doc")
    expect(secondMax > firstMax).toBe(true)
    expect(secondMax).toMatch(ID_REGEX)
  })
})
