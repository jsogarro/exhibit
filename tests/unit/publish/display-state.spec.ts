import { readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  deriveDisplayState,
  type DisplayState,
  type DisplayStateInput,
} from "../../../core/domain/publish/display-state"
import type { VersionState } from "../../../core/domain/publish/state-machine"
import type { PageStatus } from "../../../core/domain/canonical/page.schema"

const VERSION_STATES: readonly VersionState[] = [
  "received",
  "queued",
  "extracting",
  "staged",
  "published",
  "superseded",
  "rejected",
  "failed",
]

const PAGE_STATUSES: readonly PageStatus[] = [
  "pending",
  "ok",
  "blank",
  "partial",
  "refused",
  "failed",
  "skipped",
]

const SKIP_STATUSES = new Set<PageStatus>(["partial", "refused", "skipped", "failed"])

function expectedFor(
  versionState: VersionState,
  pageStatus: PageStatus,
  hasBlockers: boolean,
): DisplayState {
  switch (versionState) {
    case "received":
    case "queued":
      return "queued"
    case "extracting":
      return "reading"
    case "staged":
      return hasBlockers ? "needs_review" : "reading"
    case "published":
    case "superseded":
      return SKIP_STATUSES.has(pageStatus) ? "ready_with_skips" : "ready"
    case "failed":
      return "failed"
    case "rejected":
      return "rejected"
  }
}

describe("derived displayState (R12)", () => {
  it("AC-34: displayState matches the R12 table for every combination of storage state and page statuses", () => {
    // Exhaustive product of versionState x pageStatus x hasBlockers
    for (const versionState of VERSION_STATES) {
      for (const pageStatus of PAGE_STATUSES) {
        for (const hasBlockers of [false, true]) {
          const actual = deriveDisplayState({
            versionState,
            pageStatuses: [pageStatus],
            hasBlockers,
          })
          expect(actual).toBe(expectedFor(versionState, pageStatus, hasBlockers))
        }
      }
    }

    // Inbox needs_approval yields awaiting_start
    expect(
      deriveDisplayState({
        versionState: null,
        inboxState: "needs_approval",
        pageStatuses: [],
      }),
    ).toBe("awaiting_start")
    expect(
      deriveDisplayState({
        versionState: "received",
        inboxState: "needs_approval",
        pageStatuses: [],
      }),
    ).toBe("awaiting_start")

    // Mixed page statuses on published version -> ready_with_skips
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok", "blank", "refused"],
      }),
    ).toBe("ready_with_skips")
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok", "partial"],
      }),
    ).toBe("ready_with_skips")
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok", "skipped"],
      }),
    ).toBe("ready_with_skips")
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok", "blank"],
      }),
    ).toBe("ready")

    // Published with keyword ready and vectors pending -> searchable (R12)
    expect(
      deriveDisplayState({
        versionState: "published",
        pageStatuses: ["ok", "ok"],
        indexState: { keywordState: "ready", vectorState: "pending" },
      }),
    ).toBe("searchable")

    // Derived, never stored: schema has no display_state column and deriveDisplayState ignores any attached displayState property
    const initSql = readFileSync(path.join(process.cwd(), "migrations/0001_init.sql"), "utf8")
    expect(initSql).not.toMatch(/\bdisplay_state\b/i)

    const withFakeStored = {
      versionState: "published",
      pageStatuses: ["ok", "refused"],
      displayState: "ready",
    } as DisplayStateInput & { readonly displayState: DisplayState }
    expect(deriveDisplayState(withFakeStored)).toBe("ready_with_skips")

    // Null versionState falls back cleanly to inboxState
    expect(deriveDisplayState({ versionState: null, inboxState: "rejected", pageStatuses: [] })).toBe("rejected")
    expect(deriveDisplayState({ versionState: null, inboxState: "failed", pageStatuses: [] })).toBe("failed")
    expect(deriveDisplayState({ versionState: null, inboxState: "receiving", pageStatuses: [] })).toBe("queued")
  })
})
