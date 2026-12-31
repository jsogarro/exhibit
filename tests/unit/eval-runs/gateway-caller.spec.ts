import { describe, expect, it } from "vitest"

import type { Gateway, UsageMeter } from "../../../core/application/ports/gateway"
import { createGatewayCaller } from "../../../eval/gateway-caller"

function fakes(denied = false, raw: unknown = { shape: "line" }) {
  const log = { routes: [] as unknown[], calls: [] as unknown[], released: 0, settled: 0 }
  const gateway = {
    route: (req: unknown) => { log.routes.push(req); return { costCeilingUsd: 0.05 } },
    call: (req: unknown, payload: unknown, parse: (r: unknown) => unknown) => {
      log.calls.push({ req, payload })
      return Promise.resolve({ value: parse(raw), record: { costMicros: 12_000, latencyMs: 40 } })
    },
  } as unknown as Gateway
  const meter = {
    reserve: () => Promise.resolve(denied ? { ok: false, reason: "cap", remainingMicros: 0 } : { ok: true, reservation: { id: "rsv_1" } }),
    release: () => { log.released += 1; return Promise.resolve() },
    settle: () => { log.settled += 1; return Promise.resolve() },
  } as unknown as UsageMeter
  return { log, gateway, meter }
}

const OPTS = { principal: { workspaceId: "ws_1" } as never, privacy: "standard" as never }

describe("gateway-backed eval caller", () => {
  it("AC-97@M1: routes the task, sends the crop as an image and returns cost and latency", async () => {
    const { gateway, meter, log } = fakes()
    const caller = createGatewayCaller({ gateway, meter, ...OPTS })
    const res = await caller.call({ task: "extract.chart.series", method: "M2", chartId: "c", prompt: "P", imageDataUrl: "data:image/jpeg;base64,AA" })
    expect(res.costUsd).toBeCloseTo(0.012)
    expect(res.latencyMs).toBe(40)
    expect(res.content).toEqual({ shape: "line" })
    const sent = log.calls[0] as { payload: { messages: { content: { type: string }[] }[] } }
    expect(sent.payload.messages[0].content.map((p) => p.type)).toEqual(["text", "image_url"])
  })

  it("AC-97@M1: a denied reservation throws and makes no model call", async () => {
    const { gateway, meter, log } = fakes(true)
    const caller = createGatewayCaller({ gateway, meter, ...OPTS })
    await expect(caller.call({ task: "extract.chart.series", method: "M2", chartId: "c", prompt: "P" })).rejects.toThrow(/cap/)
    expect(log.calls).toHaveLength(0)
  })

  it("AC-97@M1: a response schema is sent as a strict json_schema response format", async () => {
    const { gateway, meter, log } = fakes()
    const schema = { type: "object", properties: { shape: { type: "string" } } }
    await createGatewayCaller({ gateway, meter, ...OPTS }).call({ task: "extract.chart.series", method: "M2", chartId: "c", prompt: "P", responseSchema: { name: "m2_response", schema } })
    const sent = log.calls[0] as { payload: { responseFormat: unknown } }
    expect(sent.payload.responseFormat).toEqual({ type: "json_schema", json_schema: { name: "m2_response", strict: true, schema } })
  })

  it("AC-97@M1: without a response schema or tools the request asks for a JSON object", async () => {
    const { gateway, meter, log } = fakes()
    await createGatewayCaller({ gateway, meter, ...OPTS }).call({ task: "extract.chart.series", method: "M2", chartId: "c", prompt: "P" })
    expect((log.calls[0] as { payload: { responseFormat: unknown } }).payload.responseFormat).toEqual({ type: "json_object" })
  })

  it("AC-97@M1: text that is not JSON keeps its finish reason and tail so the call log shows why", async () => {
    const raw = { choices: [{ message: { content: `{"shape": "li` }, finish_reason: "length" }] }
    const { gateway, meter } = fakes(false, raw)
    const res = await createGatewayCaller({ gateway, meter, ...OPTS }).call({ task: "extract.chart.series", method: "M2", chartId: "c", prompt: "P" })
    expect(res.content).toEqual({ unparseable: true, finishReason: "MAX_TOKENS", tail: `{"shape": "li` })
  })

  it("AC-97@M1: a tool-call reply that is not an envelope returns no tool call but keeps what came back", async () => {
    const { gateway, meter } = fakes(false, { choices: [{ message: { content: `{"title":"t"}` }, finish_reason: "stop" }] })
    const res = await createGatewayCaller({ gateway, meter, ...OPTS }).call({ task: "extract.chart.series", method: "path-i", chartId: "c", prompt: "P", tools: [{ name: "plot_line", schema: {} }] })
    expect(res.toolCalls).toEqual([])
    expect(res.content).toEqual({ title: "t" })
  })
})
