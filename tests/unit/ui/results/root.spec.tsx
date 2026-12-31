import { act, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"

import { RootSurface } from "../../../../ui/results/RootSurface"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

const url = vi.hoisted(() => ({ value: "q=debt" }))
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(url.value) }))
vi.mock("../../../../ui/results/Results", () => ({ Results: () => <p>Gallery</p> }))

it("root: ask id or pending submission takes precedence over results and the registered Home view", () => {
  let changed: () => void = vi.fn()
  const askSubmit = { pending: false, submit: vi.fn(), subscribe: (listener: () => void) => { changed = listener; return vi.fn() } }
  const slots = { ...EMPTY_SLOTS, askSubmit, rootViews: {
    home: { View: () => <p>Home</p> },
    ask: { active: (params: URLSearchParams, pending: boolean) => pending || params.has("ask"), View: () => <p>Ask</p> },
  } }
  const view = () => <SlotsContext.Provider value={slots}><RootSurface /></SlotsContext.Provider>
  window.history.replaceState(null, "", "/?q=debt")
  const result = render(view())
  expect(screen.getByText("Gallery")).toBeTruthy()
  act(() => { askSubmit.pending = true; changed() })
  expect(screen.getByText("Ask")).toBeTruthy()
  askSubmit.pending = false
  url.value = "ask=ask_123"
  window.history.replaceState(null, "", "/?" + url.value)
  result.rerender(view())
  expect(screen.getByText("Ask")).toBeTruthy()
  url.value = ""
  window.history.replaceState(null, "", "/")
  result.rerender(view())
  expect(screen.getByText("Home")).toBeTruthy()
})
