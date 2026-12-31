import { expect, it, vi } from "vitest"
import * as composition from "../../../core/compose"
import { requirePage } from "../../../app/_boundary/page-gate"
import { authHeaders } from "../ingest/helpers"
import { audioForm, voiceHarness } from "./helpers"

vi.mock("next/headers", () => ({ headers: () => new Headers(authHeaders()) }))

it("AC-88: GET /v1/me and requirePage() report capabilities.speech {stt, tts} equal to rule-table eligibility", async (ctx) => {
  for (const disabled of [[], ["stt"], ["tts"], ["stt", "tts"]]) {
    const h = await voiceHarness(ctx, disabled)
    vi.spyOn(composition, "getOrCreateContainer").mockReturnValue(h.container)
    vi.spyOn(h.container, "getLocalToken").mockReturnValue(authHeaders().authorization.slice(7))
    const expected = {
      capabilities: { speech: { stt: !disabled.includes("stt"), tts: !disabled.includes("tts") } },
    }
    const res = await h.dispatch(new Request("http://127.0.0.1:3000/v1/me", { headers: authHeaders() }))
    expect(await res.json()).toMatchObject(expected)
    const route = vi.spyOn(h.container.gateway, "route")
    expect(await requirePage()).toMatchObject(expected)
    expect(route).not.toHaveBeenCalled()
    route.mockRestore()
    expect(h.calls).toHaveLength(0)
  }
})

it("api: transcriptions accept audio/webm;codecs=opus and audio/mp4 (the MediaRecorder types Chromium, Firefox and Safari produce) and reject other types with 415", async (ctx) => {
  const h = await voiceHarness(ctx)
  for (const type of ["webm", "mp4"] as const) {
    expect((await h.post("transcriptions", audioForm(type))).status).toBe(200)
  }
  expect((await h.post("transcriptions", audioForm("webm", "audio/mpeg"))).status).toBe(415)
  expect((await h.post("transcriptions", "invalid container", {"content-type":"audio/mp4"})).status).toBe(400)
  expect(h.calls).toHaveLength(2)
})
