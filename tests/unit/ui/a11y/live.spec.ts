import { describe, expect, it } from "vitest"

import { createLiveLog } from "../../../../ui/a11y/live"

describe("liveLog polite announcer", () => {
  it("liveLog: one message per settled event, repeated identical messages are re-announced, and progress speaks only at 10 % steps", () => {
    const emitted: { readonly text: string; readonly seq: number }[] = []
    const live = createLiveLog((entry) => {
      emitted.push(entry)
    })

    // Settled events announce once each
    live.announce("Copied link")
    expect(emitted).toHaveLength(1)
    expect(emitted[0].text).toBe("Copied link")

    // Repeated identical message gets a distinct sequence so screen readers re-announce it
    live.announce("Copied link")
    expect(emitted).toHaveLength(2)
    expect(emitted[1].text).toBe("Copied link")
    expect(emitted[1].seq).toBeGreaterThan(emitted[0].seq)

    // Progress speaks only at 10% steps (0% -> 10% -> 20% -> ... -> 100%)
    const before = emitted.length
    live.announceProgress({ key: "upload-1", done: 4, total: 100, text: "Reading 4%" })
    live.announceProgress({ key: "upload-1", done: 9, total: 100, text: "Reading 9%" })
    expect(emitted).toHaveLength(before)

    live.announceProgress({ key: "upload-1", done: 10, total: 100, text: "Reading 10%" })
    live.announceProgress({ key: "upload-1", done: 15, total: 100, text: "Reading 15%" })
    live.announceProgress({ key: "upload-1", done: 19, total: 100, text: "Reading 19%" })
    expect(emitted).toHaveLength(before + 1)
    expect(emitted[before].text).toBe("Reading 10%")

    live.announceProgress({ key: "upload-1", done: 22, total: 100, text: "Reading 22%" })
    expect(emitted).toHaveLength(before + 2)
    expect(emitted[before + 1].text).toBe("Reading 22%")

    live.announceProgress({ key: "upload-1", done: 100, total: 100, text: "Reading 100%" })
    expect(emitted).toHaveLength(before + 3)
    expect(emitted[before + 2].text).toBe("Reading 100%")
  })
})
