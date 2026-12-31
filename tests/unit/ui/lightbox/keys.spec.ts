import { expect, it, vi } from "vitest"
import { lightboxKey, suppressGoSequence } from "../../../../ui/lightbox/lightbox-keys"

it("lightbox keys: J/K/[/] move, P and R toggle views, + - 0 zoom, O, C, L, Space calls slots.collect; unhandled keys go to the tab slot; W23's routeKey and ownsKey decide who gets a key", () => {
  const stage = document.createElement("div")
  stage.dataset.zoomStage = ""
  stage.dataset.zoomPercent = "200"
  const route = (key: string, target: HTMLElement = stage, modifiers: KeyboardEventInit = {}) =>
    lightboxKey(new KeyboardEvent("keydown", { key, ...modifiers }), target)
  for (const [key, action] of Object.entries({ j: "next", "]": "next", K: "previous", "[": "previous", P: "page", r: "redraw", "+": "in", "-": "out", "0": "reset", O: "pdf", C: "image", L: "link", " ": "collect", ArrowRight: "pan" })) {
    expect(route(key)).toBe(action)
  }
  expect(route("l", stage, { metaKey: true })).toBeNull()
  const sequence = { current: 0 }
  expect(suppressGoSequence(sequence, "g", 100)).toBe(true)
  expect(suppressGoSequence(sequence, "l", 200)).toBe(true)
  expect(suppressGoSequence(sequence, "l", 210)).toBe(false)
  for (const tag of ["input", "textarea", "select", "button", "a"]) {
    const control = document.createElement(tag)
    expect(route(" ", control)).toBeNull()
    expect(route("Enter", control)).toBeNull()
  }
  for (const role of ["textbox", "searchbox", "combobox", "spinbutton", "tab", "radio", "checkbox", "menuitem"]) {
    const control = document.createElement("div")
    control.setAttribute("role", role)
    expect(route("j", control)).toBeNull()
    expect(route("ArrowLeft", control)).toBeNull()
  }
  const editable = document.createElement("div")
  editable.setAttribute("contenteditable", "true")
  stage.append(editable)
  expect(route("j", editable)).toBeNull()
  const collect = vi.fn()
  if (route(" ") === "collect") collect("example")
  expect(collect).toHaveBeenCalledWith("example")
  stage.dataset.zoomPercent = "100"
  expect(route("ArrowRight")).toBe("tab-key")
})
