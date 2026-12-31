"use client"

import { useSearchParams } from "next/navigation"
import { useCallback, useMemo, useSyncExternalStore } from "react"

import type { HistoryAction } from "./history"
import { buildSearchString, parseUrlParams, type UrlParams } from "./params"

export interface UrlState {
  readonly params: UrlParams
  readonly search: string
  // Writes the address bar without a navigation: Next syncs useSearchParams with history.pushState/replaceState.
  readonly write: (next: UrlParams, action: HistoryAction) => void
}

const urlChange = "exhibit-results-url"

function subscribe(listener: () => void) {
  window.addEventListener("popstate", listener)
  window.addEventListener(urlChange, listener)
  return () => {
    window.removeEventListener("popstate", listener)
    window.removeEventListener(urlChange, listener)
  }
}

function currentSearch() {
  return window.location.search.slice(1)
}

export function useUrlState(): UrlState {
  const searchParams = useSearchParams()
  const search = useSyncExternalStore(subscribe, currentSearch, () => searchParams.toString())
  const params = useMemo(() => parseUrlParams(new URLSearchParams(search)), [search])
  const write = useCallback((next: UrlParams, action: HistoryAction) => {
    if (action === "none") return
    const qs = buildSearchString(next)
    const url = qs ? `/?${qs}` : "/"
    if (action === "push") window.history.pushState(null, "", url)
    else window.history.replaceState(null, "", url)
    window.dispatchEvent(new Event(urlChange))
  }, [])
  return { params, search, write }
}
