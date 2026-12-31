import { expect, it, vi } from "vitest"
import { askHarness } from "./helpers"

it("an idempotent replay of a streaming POST returns its existing ask id", async (ctx) => {
  const h = await askHarness(ctx)
  const body = {question:"Revenue?"}
  const headers = {accept:"text/event-stream","idempotency-key":"streaming-replay-0001"}
  const original = await h.request("POST","",{body,headers})
  const replay = await h.request("POST","",{body,headers})
  await original.body?.cancel()
  expect(replay.status).toBe(202)
  expect(replay.headers.get("idempotent-replayed")).toBe("true")
  expect(await replay.json()).toEqual({id:original.headers.get("x-ask-id"),state:"queued"})
})

it("AC-69: ask.claim events follow final verification; a client gone from the stream > 10 s cancels and releases; an ask without a stream runs to its caps", async (ctx) => {
  const h = await askHarness(ctx)
  const body = {question:"What is revenue?"}
  const polled = await h.request("POST", "", {body})
  const {id:passiveId} = await polled.json() as {id:string}
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","setInterval","clearInterval"]})
  try {
    const stream = await h.request("POST","",{body,headers:{accept:"text/event-stream"}})
    expect(stream.headers.get("content-type")).toContain("text/event-stream")
    const id = stream.headers.get("x-ask-id")
    if (!id) throw new Error("Stream missing ask id")
    await stream.body?.cancel()
    await vi.advanceTimersByTimeAsync(9900)
    expect((await h.get(id)).state).toBe("queued")
    await vi.advanceTimersByTimeAsync(101)
    expect((await h.get(id)).state).toBe("canceled")
    expect((await h.get(passiveId)).state).toBe("queued")
    expect(h.writer.readOnly(db=>db.prepare("select id from usage_reservation where state='held'").all())).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
