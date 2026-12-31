"use client"

import { useCallback, useSyncExternalStore, type ComponentType } from "react"

import { useSlots } from "../shell/slot-types"
import { hasResultsParams } from "../url/params"
import { useUrlState } from "../url/use-url-state"
import { Results } from "./Results"

// W32 registers `rootViews.home`; its slot type is not part of the shell contract yet.
interface HomeRootView {
  readonly View: ComponentType
}

export function RootSurface({ initialEmptyLibrary = false }: { readonly initialEmptyLibrary?: boolean } = {}) {
  const slots = useSlots()
  const { params, search, write } = useUrlState()
  const askSlot = slots.askSubmit
  const askPending = useSyncExternalStore(
    useCallback((onChange) => askSlot?.subscribe(onChange) ?? (() => { /* No subscription until the Ask feature registers. */ }), [askSlot]),
    () => askSlot?.pending ?? false,
    () => false,
  )

  const ask = slots.rootViews.ask
  if (ask?.active(new URLSearchParams(search), askPending)) return <ask.View />
  const home = (slots.rootViews as { readonly home?: HomeRootView | null }).home
  if (home && !hasResultsParams(params)) return <home.View />
  return <Results params={params} write={write} initialEmptyLibrary={initialEmptyLibrary} />
}
