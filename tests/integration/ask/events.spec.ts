import { expect, it } from "vitest"
import { createFakeGatewayTransport } from "../../../core/adapters/gateway-fake"
import { drainWorkerJobs } from "../ingest/helpers"
import { modelOutcome } from "../stage2/helpers"
import { askHarness } from "./helpers"

it("AC-69: an ask streams ask.started, ask.retrieved, ask.claim per released sentence and one terminal event in that order, and GET /v1/asks/{id}/events replays them after Last-Event-ID", async (ctx) => {
  const transport = createFakeGatewayTransport((req) => modelOutcome(req.task === "answer.plan"
    ? { requested: [], nextQuery: null }
    : { sentences: [{ kind: "framing", sentenceId: "intro", templateId: "intro.question" }] }))
  const h = await askHarness(ctx, { overrides: { gatewayTransport: transport } })
  const created = await h.request("POST", "", {body:{ question: "Revenue?" }})
  expect(created.status).toBe(202)
  const { id } = await created.json() as { id: string }
  await drainWorkerJobs(h.container)
  expect((await h.get(id)).state).toBe("abstained")
  const events = await h.request("GET", `/${id}/events`)
  expect(events.headers.get("content-type")).toMatch(/text\/event-stream/)
  const raw = await events.text()
  const stages = [...raw.matchAll(/^event: (ask\.[\w.]+)/gm)].map((m) => m[1])
  expect(stages).toEqual(["ask.started", "ask.retrieved", "ask.claim", "ask.abstained"])
  const seq = /^id: (\d+)/m.exec(raw)?.[1]
  expect(seq).toBeDefined()
  const replay = await (await h.request("GET", `/${id}/events`, {headers:{ "last-event-id": seq ?? "" }})).text()
  expect(replay).not.toContain("ask.started")
  expect(replay).toContain("ask.claim")
})
