"use client"

import { useCallback, useSyncExternalStore } from "react"

export const SHORTCUTS_STORAGE_KEY = "exhibit.singleKeyShortcuts"
const SHORTCUTS_EVENT = "exhibit:shortcuts-pref-changed"

export function readShortcutsEnabled(): boolean {
  if (typeof window === "undefined") return true
  try {
    return window.localStorage.getItem(SHORTCUTS_STORAGE_KEY) !== "off"
  } catch {
    return true
  }
}

export function writeShortcutsEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(SHORTCUTS_STORAGE_KEY, enabled ? "on" : "off")
  } catch {
    // Storage unavailable; keep in-memory state only
  }
  window.dispatchEvent(new CustomEvent(SHORTCUTS_EVENT, { detail: enabled }))
}

function subscribeShortcuts(onChange: () => void): () => void {
  const onStorage = (ev: StorageEvent): void => {
    if (ev.key === SHORTCUTS_STORAGE_KEY) onChange()
  }
  window.addEventListener(SHORTCUTS_EVENT, onChange)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(SHORTCUTS_EVENT, onChange)
    window.removeEventListener("storage", onStorage)
  }
}

export function useShortcutsEnabled(): readonly [boolean, (next: boolean) => void] {
  const enabled = useSyncExternalStore(subscribeShortcuts, readShortcutsEnabled, () => true)

  const setEnabled = useCallback((next: boolean) => {
    writeShortcutsEnabled(next)
  }, [])

  return [enabled, setEnabled] as const
}
