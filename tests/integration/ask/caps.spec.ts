import { expect, it, vi } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { createOpenRouterTransport } from "../../../core/adapters/gateway-openrouter/client"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { askHarness, runClaimedAsk } from "./helpers"

it("an ask that reaches its deadline during reservation releases the hold once before calling the gateway", async (ctx) => {
  let ms = Date.UTC(2026, 11, 28)
  const clock = { now: () => new Date(ms) }
  const transport = createFakeGatewayTransport(() => modelOutcome({ requested: [], nextQuery: null }))
  const h = await askHarness(ctx, { overrides: { clock, gatewayTransport: transport } })
  const meter = h.container.usageMeter
  const reserve = meter.reserve.bind(meter)
  vi.spyOn(meter, "reserve").mockImplementation(async (...args) => {
    const result = await reserve(...args)
    ms += 90_000
    return result
  })
  const release = vi.spyOn(meter, "release")
  const post = await h.request("POST", "", { body: { question: "Compare revenue" } })
  expect(post.status).toBe(202)
  const { id } = await post.json() as { id: string }
  await runClaimedAsk(h)
  expect((await h.get(id)).answer?.capReached).toBe("wall_clock")
  expect(release).toHaveBeenCalledTimes(1)
  expect(transport.requests).toHaveLength(0)
  expect(h.writer.readOnly(db => db.prepare("select id from usage_reservation where state='held'").all())).toEqual([])
})

const cases = [
  ["model calls", "model_calls", 6], ["rounds", "retrieval_rounds", 3],
  ["retries", "retries", 3], ["wall clock", "wall_clock", 1],
] as const
for (const [label, cap, attempts] of cases) {
  it(`AC-137: with a non-converging fake gateway, an ask stops at the ${label} cap with capReached set, state partial or abstained, and no reservation held`, async (ctx) => {
    let ms = Date.UTC(2026, 11, 28)
    const clock = { now: () => new Date(ms), sleep: (n: number) => { ms += n; return Promise.resolve() } }
    const transport = createFakeGatewayTransport((req) => {
      if (cap === "retries" || cap === "wall_clock") {
        return { kind: "error", message: "Temporary failure", status: 429, retryAfter: cap === "wall_clock" ? "90" : "1" }
      }
      if (cap === "model_calls" && req.hopIndex === 0) return modelOutcome({ badPlan: true })
      return modelOutcome({ requested: [], nextQuery: "more revenue" })
    })
    const h = await askHarness(ctx, { overrides: { clock, gatewayTransport: transport },
      config: cap === "model_calls" ? { CS_ASK_MAX_RETRIEVAL_ROUNDS: "10" } : {} })
    const created = await h.request("POST", "", {body:{ question: "Compare revenue" }})
    expect(created.status).toBe(202)
    const { id } = await created.json() as {id:string}
    await drainWorkerJobs(h.container)
    const {answer} = await h.get(id)
    expect(answer).toMatchObject({capReached:cap,state:"abstained"})
    expect(transport.requests).toHaveLength(attempts)
    const ledger = h.writer.readOnly((db) => db.prepare("select id from usage_ledger where ask_id=?").all(id))
    expect(ledger).toHaveLength(attempts)
    expect(h.writer.readOnly((db) => db.prepare("select id from usage_reservation where state='held'").all())).toEqual([])
    if (cap === "wall_clock") expect(ms-Date.UTC(2026,11,28)).toBe(90_000)
  })
}

it("counts a recovered OpenRouter retry and stops before the next model call", async (ctx) => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockImplementation(() => Promise.resolve(Response.json({
      model: "google/gemini-2.5-flash-lite",
      choices: [{ message: { content: JSON.stringify({ requested: [], nextQuery: null }) }, finish_reason: "stop" }],
    })))
  const transport = createOpenRouterTransport({ baseUrl: "http://localhost", fetchImpl })
  const clock = { now: () => new Date("2026-12-28"), sleep: () => Promise.resolve() }
  const h = await askHarness(ctx, { overrides: { clock, gatewayTransport: transport },
    config: { CS_ASK_MAX_MODEL_CALLS: "2" } })
  const response = await h.request("POST", "", { body: { question: "Compare revenue" } })
  const { id } = await response.json() as { id: string }
  await drainWorkerJobs(h.container)
  expect(fetchImpl).toHaveBeenCalledTimes(2)
  expect((await h.get(id)).answer?.capReached).toBe("model_calls")
  expect(h.writer.readOnly(db => db.prepare("select task,status from usage_ledger where ask_id=? order by rowid").all(id)))
    .toEqual([{ task: "answer.plan", status: "error" }, { task: "answer.plan", status: "ok" }])
})

it("shares the logical call's retry allowance across its fallback models", async (ctx) => {
  const transport = createFakeGatewayTransport((_req, index) => index === 1
    ? modelOutcome({ badPlan: true })
    : { kind: "error", message: "Unavailable", status: 503 })
  const clock = { now: () => new Date("2026-12-28"), sleep: () => Promise.resolve() }
  const h = await askHarness(ctx, { overrides: { clock, gatewayTransport: transport },
    config: { CS_ASK_MAX_RETRIES: "1" } })
  const response = await h.request("POST", "", { body: { question: "Compare revenue" } })
  const { id } = await response.json() as { id: string }
  await drainWorkerJobs(h.container)
  expect(transport.requests.map(req => req.hopIndex)).toEqual([0, 0, 1])
  expect((await h.get(id)).answer?.capReached).toBe("retries")
  expect(h.writer.readOnly(db => db.prepare("select id from usage_ledger where ask_id=?").all(id))).toHaveLength(3)
})
