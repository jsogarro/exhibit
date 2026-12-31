import type { UrlParams } from "../url/params"

type Changes = Partial<Record<"item" | "v" | "tab" | "ed" | "version", string | undefined>>
export function lightboxHref(changes: Changes) {
  const url = new URL(location.href)
  for (const [key, value] of Object.entries(changes)) {
    if (value) url.searchParams.set(key, value)
    else url.searchParams.delete(key)
  }
  return url.pathname + url.search + url.hash
}

export function openedBy() {
  const state = history.state as { lightboxOpenedBy?: "app" | "url" } | null
  return state?.lightboxOpenedBy
}

export function replaceLightbox(changes: Changes, origin = openedBy()) {
  window.history.replaceState({ lightboxOpenedBy: origin }, "", lightboxHref(changes))
  window.dispatchEvent(new Event("exhibit-results-url"))
}

export function selectItem(item: string) {
  replaceLightbox({ item, ed: undefined, version: undefined, tab: undefined })
}

export function itemOrder(): string[] {
  const elements = document.querySelectorAll<HTMLElement>("main [data-item-id]")
  return [...new Set(Array.from(elements, element => element.dataset.itemId ?? "").filter(Boolean))]
}

export function nextView(view: UrlParams["v"], command: "page" | "redraw") {
  return view === command ? "crop" : command
}
