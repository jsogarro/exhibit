import { describe, expect, it } from "vitest"

import {
  ALLOWED_VERSION_TRANSITIONS,
  assertVersionTransition,
  canTransitionVersionState,
  IllegalVersionTransitionError,
  type VersionState,
} from "../../../core/domain/publish/state-machine"

const ALL_STATES: readonly VersionState[] = [
  "received",
  "queued",
  "extracting",
  "staged",
  "published",
  "superseded",
  "rejected",
  "failed",
]

describe("document version state machine (A§6.1)", () => {
  it("AC-31: version state machine allows only A§6.1 transitions and throws on illegal transitions", () => {
    const expectedAllowed: Readonly<Record<VersionState, readonly VersionState[]>> = {
      received: ["queued", "rejected"],
      queued: ["extracting", "rejected"],
      extracting: ["staged", "failed"],
      staged: ["published", "staged"],
      published: ["superseded"],
      superseded: ["published"],
      rejected: [],
      failed: [],
    }

    for (const from of ALL_STATES) {
      expect([...ALLOWED_VERSION_TRANSITIONS[from]].toSorted()).toEqual(
        [...expectedAllowed[from]].toSorted(),
      )
      for (const to of ALL_STATES) {
        const shouldAllow = expectedAllowed[from].includes(to)
        expect(canTransitionVersionState(from, to)).toBe(shouldAllow)
        if (shouldAllow) {
          expect(() => {
            assertVersionTransition(from, to)
          }).not.toThrow()
        } else {
          expect(() => {
            assertVersionTransition(from, to)
          }).toThrow(IllegalVersionTransitionError)
        }
      }
    }
  })
})
