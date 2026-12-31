import { expect, it } from "vitest"
import { audioForm, voiceHarness } from "./helpers"
import tones from "../../fixtures/audio/tones.json"

it("AC-88: requests failing the boundary, over 10 MB, over 60 s or over budget are rejected before any model call", async (ctx) => {
  const h = await voiceHarness(ctx)
  const subject = { type: "answer", id: await h.seedAnswer() }
  const foreign = { origin: "http://localhost:3001" }
  expect((await h.post("transcriptions", audioForm(), foreign)).status).toBe(403)
  expect((await h.speak(subject, foreign)).status).toBe(403)
  const mp4 = Buffer.from(tones.mp4, "base64")
  const padding = Buffer.alloc(10_000_001 - mp4.length)
  padding.writeUInt32BE(padding.length)
  padding.write("free", 4)
  const padded = new FormData()
  padded.append("audio", new Blob([mp4, padding], { type: "audio/mp4" }), "tone.mp4")
  expect((await h.post("transcriptions", padded)).status).toBe(413)
  expect(h.calls).toHaveLength(0)
  const oversized = new Uint8Array(10_000_001)
  expect((await h.post("transcriptions", oversized, { "content-type": "audio/webm;codecs=opus" })).status).toBe(
    413,
  )
  expect((await h.post("speech", oversized, { "content-type": "application/json" })).status).toBe(413)
  expect((await h.post("transcriptions", audioForm("overlong"))).status).toBe(413)
  await h.writer.write((db) =>
    db
      .prepare(
        "insert into usage_limit (workspace_id,scope,scope_id,period,limit_micros,mode) values (?,'workspace',?,'day',1,'block')",
      )
      .run(h.principal.workspaceId, h.principal.workspaceId),
  )
  for (const reply of [await h.post("transcriptions", audioForm()), await h.speak(subject)]) {
    expect(reply.status).toBe(429)
    expect(await reply.json()).toMatchObject({ code: "budget_exhausted" })
  }
  expect(h.calls).toHaveLength(0)
})
