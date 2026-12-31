import { describe, expect, it } from "vitest"

import { createInitialShortcutState, reduceShortcutKey, type ShortcutAction } from "../../../../ui/keyboard/shortcuts"

describe("global keyboard shortcuts reducer (MVP)", () => {
  it("shortcuts: global keys do nothing when disabled or in text fields; G H, G L and G S navigate within 1 s while hidden routes G C and G D are inactive", () => {
    const base = createInitialShortcutState()

    // Disabled -> ignores /, ?, and G sequences
    const disabledSlash = reduceShortcutKey(base, {
      key: "/",
      nowMs: 1000,
      enabled: false,
      inTextField: false,
      modalOpen: false,
    })
    expect(disabledSlash.action).toBeNull()

    // Inside text field -> ignores /, ?, and G sequences
    const inInputSlash = reduceShortcutKey(base, {
      key: "/",
      nowMs: 1000,
      enabled: true,
      inTextField: true,
      modalOpen: false,
    })
    expect(inInputSlash.action).toBeNull()

    // Enabled outside text field: / focuses query box, ? opens shortcut sheet
    expect(
      reduceShortcutKey(base, { key: "/", nowMs: 1000, enabled: true, inTextField: false, modalOpen: false }).action,
    ).toEqual<ShortcutAction>({ type: "focus-query" })
    expect(
      reduceShortcutKey(base, { key: "?", nowMs: 1000, enabled: true, inTextField: false, modalOpen: false }).action,
    ).toEqual<ShortcutAction>({ type: "open-shortcuts" })

    // G then S within 1000 ms navigates to /sources
    const afterG = reduceShortcutKey(base, { key: "g", nowMs: 2000, enabled: true, inTextField: false, modalOpen: false })
    expect(afterG.action).toBeNull()
    expect(afterG.state.pendingPrefix).toBe("g")

    const afterS = reduceShortcutKey(afterG.state, { key: "s", nowMs: 2800, enabled: true, inTextField: false, modalOpen: false })
    expect(afterS.action).toEqual<ShortcutAction>({ type: "navigate", href: "/sources" })
    expect(afterS.state.pendingPrefix).toBeNull()

    // G then S after > 1000 ms expires and does not navigate
    const expired = reduceShortcutKey(afterG.state, { key: "s", nowMs: 3500, enabled: true, inTextField: false, modalOpen: false })
    expect(expired.action).toBeNull()
    expect(expired.state.pendingPrefix).toBeNull()

    // Active G targets: H -> /, L -> /library, S -> /sources
    const activeTargets: readonly [string, string][] = [
      ["h", "/"],
      ["l", "/library"],
      ["s", "/sources"],
    ]
    for (const [k, href] of activeTargets) {
      const g = reduceShortcutKey(base, { key: "G", nowMs: 5000, enabled: true, inTextField: false, modalOpen: false })
      const nav = reduceShortcutKey(g.state, { key: k, nowMs: 5200, enabled: true, inTextField: false, modalOpen: false })
      expect(nav.action).toEqual<ShortcutAction>({ type: "navigate", href })
    }

    // Hidden MVP targets: C (/collections), D (/dashboards) do not navigate
    for (const hiddenKey of ["c", "d"]) {
      const g = reduceShortcutKey(base, { key: "G", nowMs: 6000, enabled: true, inTextField: false, modalOpen: false })
      const nav = reduceShortcutKey(g.state, { key: hiddenKey, nowMs: 6200, enabled: true, inTextField: false, modalOpen: false })
      expect(nav.action, `G ${hiddenKey} must not navigate in MVP`).toBeNull()
      expect(nav.state.pendingPrefix).toBeNull()
    }
  })
})
