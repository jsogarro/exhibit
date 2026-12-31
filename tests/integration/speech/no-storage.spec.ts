import fs from "node:fs/promises"
import { expect, it, vi } from "vitest"
import { audioForm, voiceHarness } from "./helpers"

it("AC-88: audio is not written to disk or blob storage", async (ctx) => {
  const h = await voiceHarness(ctx)
  const subject = { type: "answer", id: await h.seedAnswer() }
  const before = await fs.readdir(h.env.dir, { recursive: true })
  const write = vi.spyOn(fs, "writeFile")
  const put = vi.spyOn(h.container.blobs, "put")
  try {
    expect((await h.post("transcriptions", audioForm())).status).toBe(200)
    expect((await h.speak(subject)).status).toBe(200)
    expect(write).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(await fs.readdir(h.env.dir, { recursive: true })).toEqual(before)
  } finally {
    write.mockRestore()
    put.mockRestore()
  }
})
