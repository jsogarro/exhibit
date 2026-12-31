import { describe, expect, it } from "vitest"

import { ownsKey, routeKey, type KeyContext, type KeyEventLike } from "../../../../ui/keyboard/route-key"

function makeEvent(overrides: Partial<KeyEventLike>): KeyEventLike {
  return {
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  }
}

function makeCtx(overrides: Partial<KeyContext> = {}): KeyContext {
  return {
    targetTag: "DIV",
    targetRole: null,
    isTextField: false,
    isInteractive: false,
    modalOpen: false,
    inGrid: false,
    inStage: false,
    stageZoomPercent: 100,
    shortcutsEnabled: true,
    ...overrides,
  }
}

describe("routeKey and ownsKey (MVP)", () => {
  it("routeKey: arrows go to widgets or zoomed stage; modal suppresses G and / while ? works; modifier keys including Ctrl/Cmd+Enter and Shift+Enter return pass except Ctrl+Home/End in grid", () => {
    // APG widgets own arrow keys
    for (const role of ["tab", "radio", "listbox", "menu", "menuitem", "grid", "gridcell"] as const) {
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
        expect(routeKey(makeEvent({ key }), makeCtx({ targetRole: role })), `${role} ${key}`).toBe("widget")
      }
    }

    // Stage owns arrows only when focused and zoomed past 100%
    expect(routeKey(makeEvent({ key: "ArrowRight" }), makeCtx({ inStage: true, stageZoomPercent: 100 }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "ArrowRight" }), makeCtx({ inStage: true, stageZoomPercent: 150 }))).toBe("stage-pan")

    // With modal open: G sequences and / do nothing, while ? still works
    expect(routeKey(makeEvent({ key: "/" }), makeCtx({ modalOpen: true }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "g" }), makeCtx({ modalOpen: true }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "?" }), makeCtx({ modalOpen: true }))).toBe("global")

    // Without modal: /, g, ? are global
    expect(routeKey(makeEvent({ key: "/" }), makeCtx())).toBe("global")
    expect(routeKey(makeEvent({ key: "g" }), makeCtx())).toBe("global")
    expect(routeKey(makeEvent({ key: "?" }), makeCtx())).toBe("global")

    // ownsKey: printable keys in text fields
    expect(ownsKey({ tagName: "INPUT", role: null, isTextField: true }, "/")).toBe(true)
    expect(ownsKey({ tagName: "TEXTAREA", role: null, isTextField: true }, "a")).toBe(true)
    expect(ownsKey({ tagName: "DIV", role: null, isTextField: false }, "/")).toBe(false)

    // ownsKey: Space and Enter on interactive controls
    for (const target of [
      { tagName: "BUTTON", role: null, isTextField: false },
      { tagName: "A", role: null, isTextField: false },
      { tagName: "DIV", role: "radio", isTextField: false },
      { tagName: "DIV", role: "tab", isTextField: false },
      { tagName: "DIV", role: "checkbox", isTextField: false },
      { tagName: "DIV", role: "menuitem", isTextField: false },
    ]) {
      expect(ownsKey(target, " "), `${target.tagName}/${String(target.role)} Space`).toBe(true)
      expect(ownsKey(target, "Enter"), `${target.tagName}/${String(target.role)} Enter`).toBe(true)
    }

    // Modifier keys return pass (never swallow browser shortcuts)
    expect(routeKey(makeEvent({ key: "c", metaKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "k", metaKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "k", ctrlKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "l", metaKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "r", metaKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "p", ctrlKey: true }), makeCtx())).toBe("pass")
    expect(routeKey(makeEvent({ key: "ArrowLeft", altKey: true }), makeCtx())).toBe("pass")

    // MVP removes forced-submit Ask/Search shortcuts; Ctrl+Home/End in grid remains
    expect(routeKey(makeEvent({ key: "Enter", ctrlKey: true }), makeCtx({ isTextField: true }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "Enter", metaKey: true }), makeCtx({ isTextField: true }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "Enter", shiftKey: true }), makeCtx({ isTextField: true }))).toBe("pass")
    expect(routeKey(makeEvent({ key: "Home", ctrlKey: true }), makeCtx({ inGrid: true }))).toBe("widget")
    expect(routeKey(makeEvent({ key: "End", ctrlKey: true }), makeCtx({ inGrid: true }))).toBe("widget")
    expect(routeKey(makeEvent({ key: "Home", ctrlKey: true }), makeCtx({ inGrid: false }))).toBe("pass")
  })
})
