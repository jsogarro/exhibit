import { describe, expect, it } from "vitest"

import {
  ALL_DISPLAY_STATES,
  formatEstimate,
  mapDisplayState,
  type DisplayState,
  type StatusTone,
} from "../../../../ui/sources/status-line"

describe("StatusLine pure mapping", () => {
  it("StatusLine: every displayState maps to the §4.9 words, tone and action", () => {
    const estimate = {
      pages: 183,
      calls: 190,
      costMicrosLow: 420_000,
      costMicrosHigh: 610_000,
    }

    expect(formatEstimate(estimate)).toBe("183 pages · about 190 model calls · $0.42–$0.61")

    const expected: readonly {
      readonly state: DisplayState
      readonly labelContains: string
      readonly tone: StatusTone
      readonly actionKind?: string
      readonly actionLabel?: string
    }[] = [
      { state: "awaiting_start", labelContains: "Waiting for your OK", tone: "neutral", actionKind: "start", actionLabel: "Start" },
      { state: "queued", labelContains: "Queued", tone: "neutral" },
      { state: "reading", labelContains: "Reading…", tone: "neutral" },
      { state: "needs_review", labelContains: "Paused", tone: "warn", actionKind: "reapprove", actionLabel: "Approve and continue" },
      { state: "searchable", labelContains: "Searchable now; full ranking in about a minute", tone: "neutral" },
      { state: "ready", labelContains: "Ready", tone: "ok" },
      { state: "ready_with_skips", labelContains: "Ready, some pages skipped.", tone: "neutral", actionKind: "reread", actionLabel: "Re-read" },
      { state: "failed", labelContains: "Failed. Nothing was saved.", tone: "bad", actionKind: "retry", actionLabel: "Retry" },
      { state: "rejected", labelContains: "Not added.", tone: "bad" },
    ]

    expect(expected.map((e) => e.state).toSorted()).toEqual([...ALL_DISPLAY_STATES].toSorted())

    const redStates: DisplayState[] = []
    for (const row of expected) {
      const mapped = mapDisplayState({
        displayState: row.state,
        estimate: row.state === "awaiting_start" ? estimate : null,
      })
      expect(mapped.label).toContain(row.labelContains)
      expect(mapped.tone).toBe(row.tone)
      if (mapped.tone === "bad") redStates.push(row.state)
      if (row.actionKind) {
        expect(mapped.action?.kind).toBe(row.actionKind)
        expect(mapped.action?.label).toBe(row.actionLabel)
      } else {
        expect(mapped.action).toBeUndefined()
      }
    }

    // Red tone appears ONLY for failed and rejected
    expect(redStates.toSorted()).toEqual(["failed", "rejected"])

    // awaiting_start includes the formatted estimate
    const awaiting = mapDisplayState({ displayState: "awaiting_start", estimate })
    expect(awaiting.detail).toBe("183 pages · about 190 model calls · $0.42–$0.61")

    // reading without job progress shows "Reading…" alone without progress bar (G16)
    const readingBare = mapDisplayState({ displayState: "reading" })
    expect(readingBare.label).toBe("Reading…")
    expect(readingBare.detail).toBeUndefined()
    expect(readingBare.progress).toBeUndefined()

    // reading with job progress shows done of total pages and percentage
    const readingProg = mapDisplayState({
      displayState: "reading",
      progress: { done: 41, total: 64, unit: "pages" },
    })
    expect(readingProg.label).toBe("Reading…")
    expect(readingProg.detail).toBe("41 of 64 pages")
    expect(readingProg.progress).toEqual({ done: 41, total: 64, percent: 64 })

    // ready_with_skips with skippedPages lists Retry page N and remains neutral (F12)
    const skipsWithPages = mapDisplayState({
      displayState: "ready_with_skips",
      skippedPages: [47],
    })
    expect(skipsWithPages.tone).toBe("neutral")
    expect(skipsWithPages.label).toBe("Ready, some pages skipped.")
    expect(skipsWithPages.skippedPages).toEqual([47])
    expect(skipsWithPages.action).toEqual({ kind: "retry_page", label: "Retry page 47", page: 47 })

    // failed with actionable failureDetail preserves label and red tone while surfacing guidance
    const failedWithDetail = mapDisplayState({
      displayState: "failed",
      failureDetail: "Missing OPENROUTER_API_KEY for the remote model route.",
    })
    expect(failedWithDetail.label).toBe("Failed. Nothing was saved.")
    expect(failedWithDetail.tone).toBe("bad")
    expect(failedWithDetail.detail).toBe("Missing OPENROUTER_API_KEY for the remote model route.")
    expect(failedWithDetail.action).toEqual({ kind: "retry", label: "Retry" })
  })
})
