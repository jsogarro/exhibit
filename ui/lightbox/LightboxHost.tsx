"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { isEditableElement, routeKey } from "../keyboard/route-key"
import { readShortcutsEnabled } from "../prefs/shortcuts"
import { focusCard } from "../results/focus"
import { useUrlState } from "../url/use-url-state"
import { Lightbox } from "./Lightbox"
import { openedBy, replaceLightbox } from "./navigation"
import { closeMethod, rememberOpener, restoreOpener } from "./opener"
import "./lightbox.css"

function rootQueryShortcut(event: KeyboardEvent) {
  if (event.key !== "/" || location.pathname !== "/" || document.querySelector("dialog:modal")) return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const route = routeKey(event, {
    targetTag: target.tagName, targetRole: target.getAttribute("role"), isTextField: isEditableElement(target),
    isInteractive: false, modalOpen: false, inGrid: false, inStage: false, stageZoomPercent: 100,
    shortcutsEnabled: readShortcutsEnabled(),
  })
  const input = document.querySelector<HTMLElement>('main input[role="combobox"]')
  if (route === "global" && input) {
    event.preventDefault()
    input.focus()
  }
}

function closeItem() {
  if (closeMethod(openedBy()) === "back") window.history.back()
  else replaceLightbox({ item: undefined, v: undefined, ed: undefined, tab: undefined, version: undefined })
}

export function LightboxHost() {
  const { params } = useUrlState()
  const open = !!params.item
  const previous = useRef<boolean | null>(null)
  const activation = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const capture = (event: Event) => {
      if (document.querySelector("dialog.item-lightbox:modal") || !(event.target instanceof HTMLElement)) return
      activation.current = event.target.closest<HTMLElement>("[data-item-id],button,a,[role=option]") ?? event.target
    }
    document.addEventListener("click", capture, true)
    document.addEventListener("keydown", capture, true)
    window.addEventListener("keydown", rootQueryShortcut)
    return () => {
      document.removeEventListener("click", capture, true)
      document.removeEventListener("keydown", capture, true)
      window.removeEventListener("keydown", rootQueryShortcut)
    }
  }, [])
  useLayoutEffect(() => {
    if (open && previous.current !== true) {
      const origin = previous.current === null ? "url" : openedBy() ?? "app"
      rememberOpener(origin === "app" ? activation.current ?? (document.activeElement as HTMLElement) : null)
      replaceLightbox({}, origin)
    } else if (!open && previous.current) {
      queueMicrotask(() => { restoreOpener(focusCard) })
      activation.current = null
    }
    previous.current = open
  }, [open])
  return params.item ? (
    <Lightbox
      id={params.ed ?? params.item}
      view={params.v ?? "crop"}
      tab={params.tab ?? "details"}
      version={params.version}
      close={closeItem}
    />
  ) : null
}
