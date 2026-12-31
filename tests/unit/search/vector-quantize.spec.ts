import { describe, expect, it } from "vitest"

import { quantizeInt8, rescoreCount } from "../../../core/adapters/search-sqlite/vector-quantize"

describe("quantizeInt8", () => {
  it("scales a unit vector by 32*sqrt(dims), independent of input magnitude", () => {
    const unit = new Float32Array(256).fill(1 / 16)
    const scaled = unit.map((x) => x * 7)
    const q = quantizeInt8(unit)
    expect(q).toBeInstanceOf(Int8Array)
    expect(q).toHaveLength(256)
    expect(q[0]).toBe(32)
    expect(Array.from(quantizeInt8(scaled))).toEqual(Array.from(q))
  })

  it("clamps outliers to the int8 range and keeps sign", () => {
    const v = new Float32Array(256)
    v[0] = 1
    v[1] = -1
    const q = quantizeInt8(v)
    expect(q[0]).toBe(127)
    expect(q[1]).toBe(-127)
  })

  it("maps the zero vector to zeros instead of NaN", () => {
    expect(Array.from(quantizeInt8(new Float32Array(8)))).toEqual(Array.from({ length: 8 }, () => 0))
  })
})

describe("rescoreCount", () => {
  it("is three times the wanted rows, floored at 32", () => {
    expect(rescoreCount(11)).toBe(33)
    expect(rescoreCount(3)).toBe(32)
    expect(rescoreCount(1000)).toBe(3000)
  })
})
