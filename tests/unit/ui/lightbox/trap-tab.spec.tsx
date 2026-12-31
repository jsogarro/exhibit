import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { Lightbox } from "../../../../ui/lightbox/Lightbox"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

function mockVisibleRects(elements: readonly HTMLElement[]): void {
  const rect = { x: 0, y: 0, width: 40, height: 24, top: 0, left: 0, bottom: 24, right: 40, toJSON: () => ({}) } as DOMRect
  for (const el of elements) {
    Object.defineProperty(el, "getClientRects", {
      configurable: true,
      value: () => ({ length: 1, 0: rect, item: () => rect, [Symbol.iterator]: function* () { yield rect } }),
    })
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Lightbox focus containment while loading", () => {
  it("keeps forward Tab inside dialog when [data-lightbox-body] is focused after Close while LoadingItem renders", () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => { /* stay pending */ }))
    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <Lightbox id="pending-item" view="crop" tab="details" close={vi.fn()} />
      </SlotsContext.Provider>,
    )

    const closeBtn = screen.getByRole("button", { name: "Close" })
    const body = document.querySelector<HTMLElement>("[data-lightbox-body]")
    if (!body) throw new Error("Missing [data-lightbox-body]")
    mockVisibleRects([closeBtn])

    expect(screen.getByTestId("loading-item")).toBeTruthy()
    body.focus()
    expect(document.activeElement).toBe(body)

    const forwardTab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    body.dispatchEvent(forwardTab)

    expect(forwardTab.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(closeBtn)
  })
})
