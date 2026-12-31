import { expect, it, vi } from "vitest"
import { rememberOpener, restoreOpener, closeMethod } from "../../../../ui/lightbox/opener"

it("opener: closing restores focus to the element that opened the lightbox (card, list row, tile, comment link, palette row), or to main when it is gone", () => {
  const main = document.createElement("main")
  main.tabIndex = -1
  document.body.append(main)
  const focusCard = vi.fn(() => false)
  for (const role of ["gridcell", "row", "button", "link", "option"]) {
    const el = document.createElement("button")
    el.setAttribute("role", role)
    main.append(el)
    rememberOpener(el)
    restoreOpener(focusCard)
    expect(document.activeElement).toBe(el)
    rememberOpener(el)
    el.remove()
    restoreOpener(focusCard)
    expect(document.activeElement).toBe(main)
  }
  expect(closeMethod("url")).toBe("replace")
  expect(closeMethod("app")).toBe("back")
  main.remove()
})
