import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { Lightbox } from "../../../../ui/lightbox/Lightbox"
import { lightboxTab } from "../../../../ui/lightbox/DetailsRail"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

it("lightbox: Space on the stage calls the registered collect slot, buttons keep Space, and the tab slot receives edition arrows", async () => {
  const item = { itemId: "test-chart", itemVersionId: "test-version", kind: "chart", title: "Credit", documentTitle: "Survey", pageNo: 1 }
  vi.stubGlobal("fetch", (url: string) => Promise.resolve(Response.json(url.includes("/v1/search") ? { data: [] } : item)))
  const toggle = vi.fn()
  const keys = vi.fn()
  const tab = lightboxTab({ id: "history", label: "History", Panel: () => <p>Earlier editions</p>, Below: () => <div data-edition-strip="" tabIndex={-1}>Edition strip</div>, keys })
  try {
    render(<SlotsContext.Provider value={{ ...EMPTY_SLOTS, collect: { toggle, isCollected: () => true, count: 2, subscribe: () => vi.fn() }, lightboxTabs: [tab] }}>
      <Lightbox id={item.itemId} view="page" tab="history" close={vi.fn()} />
    </SlotsContext.Provider>)
    const collect = await screen.findByRole("button", { name: "Collect (2)" })
    const body = document.querySelector<HTMLElement>("[data-lightbox-body]")
    if (!body) throw new Error("Lightbox body missing")
    fireEvent.keyDown(body, { key: " " })
    expect(toggle).toHaveBeenCalledExactlyOnceWith(item.itemId)
    fireEvent.keyDown(collect, { key: " " })
    expect(toggle).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole("tab", { name: "History" }), { key: "ArrowLeft" })
    expect(keys).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByText("Edition strip"), { key: "ArrowRight" })
    expect(keys).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
