import { fireEvent, render, screen, within } from "@testing-library/react"
import { createRef } from "react"
import { describe, expect, it, vi } from "vitest"

import { ShortcutSheet } from "../../../../ui/keyboard/ShortcutSheet"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"
import { TopBar } from "../../../../ui/shell/TopBar"

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings/appearance",
}))

describe("MVP shell navigation and shortcut sheet", () => {
  it("TopBar shows Search, Chat, Library, Add PDFs and Settings on desktop and mobile while hiding Collections and Dashboards", () => {
    const ref = createRef<HTMLInputElement>()
    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <TopBar queryInputRef={ref} showQueryBox={true} onOpenShortcuts={vi.fn()} onNavigate={vi.fn()} />
      </SlotsContext.Provider>,
    )

    const desktopNav = screen.getByRole("navigation", { name: "Primary" })
    expect(within(desktopNav).getByRole("link", { name: "Search" }).getAttribute("href")).toBe("/")
    expect(within(desktopNav).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe("/chat")
    expect(within(desktopNav).getByRole("link", { name: "Library" }).getAttribute("href")).toBe("/library")
    expect(within(desktopNav).queryByRole("link", { name: "Collections" })).toBeNull()
    expect(within(desktopNav).queryByRole("link", { name: "Dashboards" })).toBeNull()

    expect(screen.getByRole("link", { name: "Add PDFs" }).getAttribute("href")).toBe("/sources")
    expect(screen.getByRole("link", { name: "Settings" }).getAttribute("href")).toBe("/settings/appearance")

    // Mobile compact menu
    fireEvent.click(screen.getByRole("button", { name: "Navigation menu" }))
    const menu = screen.getByRole("menu", { name: "Navigation menu" })
    expect(within(menu).getByRole("menuitem", { name: "Search" }).getAttribute("href")).toBe("/")
    expect(within(menu).getByRole("menuitem", { name: "Chat" }).getAttribute("href")).toBe("/chat")
    expect(within(menu).getByRole("menuitem", { name: "Library" }).getAttribute("href")).toBe("/library")
    expect(within(menu).getByRole("menuitem", { name: "Add PDFs" }).getAttribute("href")).toBe("/sources")
    expect(within(menu).getByRole("menuitem", { name: "Settings" }).getAttribute("href")).toBe("/settings/appearance")
    expect(within(menu).getByRole("menuitem", { name: "Keyboard shortcuts" })).toBeTruthy()
    expect(within(menu).queryByRole("menuitem", { name: "Collections" })).toBeNull()
    expect(within(menu).queryByRole("menuitem", { name: "Dashboards" })).toBeNull()
  })

  it("ShortcutSheet includes Go to Library and omits Force Ask, Force Search, Collections, Dashboards and Collect", () => {
    render(
      <DialogStackProvider>
        <ShortcutSheet open={true} onClose={vi.fn()} />
      </DialogStackProvider>,
    )

    const sheet = screen.getByTestId("shortcut-sheet")
    expect(within(sheet).getByText("Focus the query box")).toBeTruthy()
    expect(within(sheet).getByText("Run search")).toBeTruthy()
    expect(within(sheet).getByText("Go to Home")).toBeTruthy()
    expect(within(sheet).getByText("Go to Library")).toBeTruthy()
    expect(within(sheet).getByText("Go to Sources")).toBeTruthy()
    expect(within(sheet).queryByText("Force Ask")).toBeNull()
    expect(within(sheet).queryByText("Force Search")).toBeNull()
    expect(within(sheet).queryByText("Go to Collections")).toBeNull()
    expect(within(sheet).queryByText("Go to Dashboards")).toBeNull()
    expect(within(sheet).queryByText(/Collect/i)).toBeNull()
  })
})
