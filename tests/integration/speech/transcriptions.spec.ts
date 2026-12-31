import { expect, it } from "vitest"
import { audioForm, voiceHarness } from "./helpers"

it("api: POST /v1/voice/transcriptions returns the transcript of a synthetic clip through the recorded stt row and never submits it as a query", async (ctx) => {
  const h = await voiceHarness(ctx)
  const res = await h.post("transcriptions", audioForm())
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ text: "You" })
  expect(h.calls.map((call) => call.task)).toEqual(["stt"])
  expect(h.writer.readOnly((db) => db.prepare("select id from ask").all())).toEqual([])
})

it("AC-88: with no eligible stt or tts row the endpoint returns 501 capability_unavailable naming the modality", async (ctx) => {
  const h = await voiceHarness(ctx, ["stt", "tts"])
  for (const [task, res] of [
    ["stt", await h.post("transcriptions", audioForm())],
    ["tts", await h.speak({ type: "answer", id: await h.seedAnswer() })],
  ] as const) {
    expect(res.status).toBe(501)
    const problem = (await res.json()) as { code: string; detail: string }
    expect(problem.code).toBe("capability_unavailable")
    expect(problem.detail).toContain(task)
  }
  expect(h.calls).toHaveLength(0)
})

it("speaks selected released sentences and refuses unknown ids and supplied prose", async (ctx) => {
  const h = await voiceHarness(ctx)
  const id = await h.seedAnswer()
  expect((await h.speak({type:"answer",id:await h.seed()})).status).toBe(404)
  expect((await h.speak({type:"answer",id:await h.seed(h.principal.workspaceId,{sentences:[]})})).status).toBe(404)
  expect((await h.speak({ type: "sentences", id, ids: ["missing"] })).status).toBe(404)
  expect((await h.speak({ type: "answer", id, text: "unreleased" })).status).toBe(400)
  const res = await h.speak({ type: "sentences", id, ids: ["s1"] })
  expect(res.headers.get("content-type")).toBe("audio/wav")
  expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(44)
  expect(h.calls.map((call) => call.payload)).toEqual([
    expect.objectContaining({ kind: "tts", input: "You asked revenue rose 300 %" }),
  ])
})
