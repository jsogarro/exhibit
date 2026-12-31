import { fireEvent, render, screen, within } from "@testing-library/react"
import { createRef } from "react"
import { describe, expect, it, vi } from "vitest"

import { focusCard, focusResults } from "../../../../ui/results/focus"
import { ResultGrid } from "../../../../ui/results/ResultGrid"
import { EMPTY_SLOTS, SlotsContext, type ShellSlots } from "../../../../ui/shell/slot-types"
import { hit } from "./fake-fetch"

type Hit = Parameters<typeof ResultGrid>[0]["items"][number]

const items = (n: number): Hit[] => Array.from({ length: n }, (_, i) => hit(i + 1) as unknown as Hit)

function mount(opts: { readonly resultVersion?: number; readonly count?: number; readonly collect?: ShellSlots["collect"] } = {}) {
  const inputRef = createRef<HTMLInputElement>()
  const slots: ShellSlots = { ...EMPTY_SLOTS, collect: opts.collect ?? null }
  const tree = (resultVersion: number) => (
    <SlotsContext.Provider value={slots}>
      <input ref={inputRef} aria-label="box" />
      <ResultGrid items={items(opts.count ?? 9)} view="grid" resultVersion={resultVersion} queryInputRef={inputRef} onOpen={vi.fn()} />
    </SlotsContext.Provider>
  )
  const view = render(tree(opts.resultVersion ?? 1))
  return { ...view, inputRef, rerenderAt: (version: number) => { view.rerender(tree(version)) } }
}

const cards = () => screen.getAllByRole("gridcell")

describe("results grid keys", () => {
  it("grid keys: Space on a focused card calls slots.collect(itemId); slots.resultsFocus (↓ from the box after Enter, or from the last suggestion) lands on the grid's single tab stop (the first card on a new result set, else the last focused); Esc in the grid returns to the box; Tab is never intercepted", () => {
    const toggle = vi.fn()
    const collect: ShellSlots["collect"] = { toggle, isCollected: () => false, count: 0, subscribe: () => vi.fn() }
    const { inputRef, rerenderAt } = mount({ collect })

    // Exactly one tab stop, and it is the first card.
    expect(cards().filter((c) => c.tabIndex === 0)).toHaveLength(1)
    expect(cards()[0].tabIndex).toBe(0)

    // ↓ from the box reaches the grid through slots.resultsFocus.
    inputRef.current?.focus()
    expect(focusResults()).toBe(true)
    expect(document.activeElement).toBe(cards()[0])

    // Space collects the focused card and never scrolls.
    const space = fireEvent.keyDown(cards()[0], { key: " " })
    expect(toggle).toHaveBeenCalledWith("itm_1")
    expect(space).toBe(false)

    // Arrows move the tab stop; the last focused card is where the next ↓ from the box lands.
    fireEvent.keyDown(cards()[0], { key: "ArrowRight" })
    expect(document.activeElement).toBe(cards()[1])
    fireEvent.keyDown(cards()[1], { key: "ArrowDown" })
    expect(document.activeElement).toBe(cards()[5])
    expect(cards().filter((c) => c.tabIndex === 0)).toEqual([cards()[5]])

    // Esc returns to the box.
    fireEvent.keyDown(cards()[5], { key: "Escape" })
    expect(document.activeElement).toBe(inputRef.current)
    expect(focusResults()).toBe(true)
    expect(document.activeElement).toBe(cards()[5])

    // A new result set resets the tab stop to the first card.
    inputRef.current?.focus()
    rerenderAt(2)
    expect(cards()[0].tabIndex).toBe(0)
    expect(focusResults()).toBe(true)
    expect(document.activeElement).toBe(cards()[0])

    // Tab is native: never default-prevented.
    expect(fireEvent.keyDown(cards()[0], { key: "Tab" })).toBe(true)
    expect(fireEvent.keyDown(cards()[0], { key: "Tab", shiftKey: true })).toBe(true)
  })

  it("grid keys: Space on a button inside a card activates the button, not the card", () => {
    const toggle = vi.fn()
    mount({ collect: { toggle, isCollected: () => false, count: 0, subscribe: () => vi.fn() } })
    const button = screen.getAllByRole("button", { name: /collect/i })[0]
    fireEvent.keyDown(button, { key: " " })
    expect(toggle).not.toHaveBeenCalled()
  })

  it("grid keys: focusCard focuses a card by item id for the lightbox to restore", () => {
    mount()
    expect(focusCard("itm_4")).toBe(true)
    expect(document.activeElement).toBe(cards()[3])
    expect(focusCard("itm_missing")).toBe(false)
  })

  it("grid keys: with no grid mounted slots.resultsFocus reports false", () => {
    expect(focusResults()).toBe(false)
  })

  it("grid keys: rows are computed row wrappers of gridcells under role=grid", () => {
    mount({ count: 9 })
    const grid = screen.getByRole("grid")
    const rows = within(grid).getAllByRole("row")
    expect(rows.map((r) => r.querySelectorAll('[role="gridcell"]').length)).toEqual([4, 4, 1])
  })
})
