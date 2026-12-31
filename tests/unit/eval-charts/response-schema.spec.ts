import { describe, expect, it } from "vitest"

import { createM2Method, createM4Method, createM5Method } from "../../../eval/charts/methods"
import type { ChartExtractionInput, ChartModelCallRequest, ChartModelCaller } from "../../../eval/charts/types"

const INPUT: ChartExtractionInput = {
  ref: { docSha256: "2".repeat(64), page: 3, regionOrdinal: 1, titleFingerprint: "fp" },
  cropDescription: "crop",
  textLayer: "layer",
}

function capturing(content: unknown): ChartModelCaller & { readonly requests: ChartModelCallRequest[] } {
  const requests: ChartModelCallRequest[] = []
  return {
    requests,
    call(req) {
      requests.push(req)
      return Promise.resolve({ content, costUsd: 0.01, latencyMs: 5 })
    },
  }
}

const M2_OK = { shape: "line", series: [{ name: "s", axis: "left", points: [{ x: "a", y: 1, labelled: false }] }] }
const M4_OK = {
  shape: "line",
  axes: { left: [{ value: 0, px: 0 }, { value: 10, px: 100 }] },
  series: [{ name: "s", axis: "left", points: [{ x: "a", yPx: 50 }] }],
}
const SECOND_OK = { shape: "line", seriesCount: 1, yMin: 1, yMax: 3 }
const INVENTED = { chart_shape: "line", series_names: ["s"] }

function propertyKeys(req: ChartModelCallRequest | undefined): string[] {
  const schema = req?.responseSchema?.schema as { properties?: Record<string, unknown> } | undefined
  return Object.keys(schema?.properties ?? {}).toSorted()
}

describe("chart arms send their response schema", () => {
  it("AC-97@M1: M2 request carries the M2 response schema, derived from the schema it parses with", async () => {
    const caller = capturing(M2_OK)
    const res = await createM2Method().extract(INPUT, caller)
    expect(res).toMatchObject({ ok: true })
    expect(caller.requests[0].responseSchema?.name).toBe("m2_response")
    expect(propertyKeys(caller.requests[0])).toEqual(["series", "shape"])
    expect(caller.requests[0].responseSchema?.schema).toMatchObject({ additionalProperties: false, required: ["shape", "series"] })
  })

  it("AC-97@M1: M4 request carries the M4 response schema", async () => {
    const caller = capturing(M4_OK)
    const res = await createM4Method().extract(INPUT, caller)
    expect(res).toMatchObject({ ok: true })
    expect(caller.requests[0].responseSchema?.name).toBe("m4_response")
    expect(propertyKeys(caller.requests[0])).toEqual(["axes", "series", "shape"])
  })

  it("AC-97@M1: the M5 second read carries the second-read schema", async () => {
    const calls: ChartModelCallRequest[] = []
    const caller: ChartModelCaller = {
      call(req) {
        calls.push(req)
        return Promise.resolve({ content: req.task === "extract.check.second" ? SECOND_OK : M2_OK, costUsd: 0.01, latencyMs: 5 })
      },
    }
    const res = await createM5Method(createM2Method()).extract(INPUT, caller)
    expect(res).toMatchObject({ ok: true })
    const second = calls.find((c) => c.task === "extract.check.second")
    expect(second?.responseSchema?.name).toBe("m5_second_read")
    expect(propertyKeys(second)).toEqual(["seriesCount", "shape", "yMax", "yMin"])
  })

  it("AC-97@M1: a response with invented keys is invalid_schema and the reason names the offending keys", async () => {
    const m2 = await createM2Method().extract(INPUT, capturing(INVENTED))
    const m4 = await createM4Method().extract(INPUT, capturing(INVENTED))
    expect(m2).toMatchObject({ ok: false, reason: "invalid_schema" })
    expect(m4).toMatchObject({ ok: false, reason: "invalid_schema" })
    expect(m2.ok ? "" : m2.detail).toContain("chart_shape")
  })

  it("AC-97@M1: an invalid second read is invalid_second_read_schema", async () => {
    const caller: ChartModelCaller = {
      call: (req) => Promise.resolve({ content: req.task === "extract.check.second" ? INVENTED : M2_OK, costUsd: 0.01, latencyMs: 5 }),
    }
    const res = await createM5Method(createM2Method()).extract(INPUT, caller)
    expect(res).toMatchObject({ ok: false, reason: "invalid_second_read_schema" })
  })
})
