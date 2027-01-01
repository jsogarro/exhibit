"use client"

import { lightboxHref } from "../lightbox/navigation"
import { rememberOpener } from "../lightbox/opener"

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/

export interface ChatUrlSnapshot {
  readonly threadId: string | null
  readonly preselectedDocIds: readonly string[]
}

export function readChatUrl(): ChatUrlSnapshot {
  if (typeof window === "undefined") return { threadId: null, preselectedDocIds: [] }
  const params = new URLSearchParams(window.location.search)
  const rawThread = params.get("thread")
  const threadId = rawThread && SAFE_ID.test(rawThread) ? rawThread : null
  const rawDocs = params.get("docs") ?? params.get("doc") ?? ""
  const preselectedDocIds = rawDocs
    .split(",")
    .map((s) => s.trim())
    .filter((s) => SAFE_ID.test(s))
  return { threadId, preselectedDocIds: [...new Set(preselectedDocIds)] }
}

export function writeThreadUrl(threadId: string | null, mode: "push" | "replace"): void {
  if (typeof window === "undefined") return
  const url = new URL(window.location.href)
  if (threadId) {
    url.searchParams.set("thread", threadId)
    url.searchParams.delete("docs")
    url.searchParams.delete("doc")
  } else {
    url.searchParams.delete("thread")
  }
  const next = `${url.pathname}${url.search}${url.hash}`
  if (next === `${window.location.pathname}${window.location.search}${window.location.hash}`) return
  if (mode === "push") window.history.pushState(null, "", next)
  else window.history.replaceState(null, "", next)
  window.dispatchEvent(new Event("exhibit-results-url"))
}

export function openVersionedLightbox(params: {
  readonly itemId: string
  readonly itemVersionId: string
  readonly view: "crop" | "page"
  readonly trigger: HTMLElement | null
}): void {
  if (typeof window === "undefined") return
  rememberOpener(params.trigger)
  const href = lightboxHref({
    item: params.itemId,
    version: params.itemVersionId,
    v: params.view,
    ed: undefined,
    tab: undefined,
  })
  window.history.pushState({ lightboxOpenedBy: "app" }, "", href)
  window.dispatchEvent(new Event("exhibit-results-url"))
}
