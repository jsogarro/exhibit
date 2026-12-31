import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import React from "react"
import { describe, expect, it, vi } from "vitest"

import { QueryBox } from "../../../../ui/search/QueryBox"
import { EMPTY_SLOTS, SlotsContext, type ShellSlots } from "../../../../ui/shell/slot-types"

describe("QueryBox component and keyboard routes (MVP)", () => {
  it("QueryBox: Enter routes keyword and question-shaped queries to /?q=, hides Ask controls and forced-submit shortcuts, and preserves listbox/resultsFocus/Esc/Tab behavior", async () => {
    const navigated: string[] = []
    const asked: string[] = []
    const focusedResults = vi.fn(() => true)
    const fetchSuggestions = vi.fn(() => Promise.resolve(["household debt", "household leverage"]))

    const slots: ShellSlots = {
      ...EMPTY_SLOTS,
      resultsFocus: focusedResults,
      askSubmit: {
        submit: (q) => {
          asked.push(q)
        },
        pending: false,
        subscribe: () => () => {
          /* no-op */
        },
      },
    }

    render(
      React.createElement(
        SlotsContext.Provider,
        { value: slots },
        React.createElement(QueryBox, {
          onNavigate: (url: string) => {
            navigated.push(url)
          },
          fetchSuggestions,
        }),
      ),
    )

    const input = screen.getByRole("combobox")

    // MVP absence: no Search/Ask mode toggle or Ask pill
    expect(screen.queryByRole("button", { name: "Ask" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull()
    expect(screen.queryByTestId("ask-mode-pill")).toBeNull()

    // 1. Typing keywords -> Enter routes to /?q=...
    input.focus()
    fireEvent.change(input, { target: { value: "household debt" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(navigated.at(-1)).toBe("/?q=household+debt")
    expect(navigated.every((u) => !u.includes("ask=new"))).toBe(true)

    // 2. Submitted state: ArrowDown with listbox closed calls slots.resultsFocus
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(focusedResults).toHaveBeenCalledTimes(1)

    // 3. Typing state: ArrowDown opens listbox; ArrowDown/ArrowUp move aria-activedescendant; ArrowDown from last calls resultsFocus
    fireEvent.change(input, { target: { value: "house" } })
    await waitFor(() => {
      expect(fetchSuggestions).toHaveBeenCalled()
    })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    const listbox = await screen.findByRole("listbox")
    expect(listbox).toBeTruthy()
    const firstActive = input.getAttribute("aria-activedescendant")
    expect(firstActive).toBeTruthy()

    fireEvent.keyDown(input, { key: "ArrowDown" })
    const secondActive = input.getAttribute("aria-activedescendant")
    expect(secondActive).toBeTruthy()
    expect(secondActive).not.toBe(firstActive)

    fireEvent.keyDown(input, { key: "ArrowUp" })
    expect(input.getAttribute("aria-activedescendant")).toBe(firstActive)

    // Move to last suggestion, then ArrowDown -> calls resultsFocus
    fireEvent.keyDown(input, { key: "ArrowDown" })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    expect(focusedResults).toHaveBeenCalledTimes(2)

    // 4. Esc 3-step: close listbox -> clear -> blur
    fireEvent.keyDown(input, { key: "ArrowDown" })
    await screen.findByRole("listbox")
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByRole("listbox")).toBeNull()
    expect((input as HTMLInputElement).value).toBe("house")

    fireEvent.keyDown(input, { key: "Escape" })
    expect((input as HTMLInputElement).value).toBe("")
    expect(document.activeElement).toBe(input)

    fireEvent.keyDown(input, { key: "Escape" })
    expect(document.activeElement).not.toBe(input)

    // 5. Tab is never intercepted
    input.focus()
    fireEvent.change(input, { target: { value: "what happened?" } })
    expect(screen.queryByTestId("ask-mode-pill")).toBeNull()
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    input.dispatchEvent(tabEvent)
    expect(tabEvent.defaultPrevented).toBe(false)

    // 6. Question-shaped input stays keyword search and never calls slots.askSubmit
    fireEvent.keyDown(input, { key: "Enter" })
    expect(navigated.at(-1)).toBe("/?q=what+happened%3F")
    expect(asked).toEqual([])

    // 7. Ctrl/Cmd+Enter and Shift+Enter do not trigger Ask or forced-submit shortcuts
    const countBefore = navigated.length
    fireEvent.change(input, { target: { value: "how did household debt change?" } })
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true })
    fireEvent.keyDown(input, { key: "Enter", metaKey: true })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
    expect(asked).toEqual([])
    expect(navigated).toHaveLength(countBefore)
  })
})
