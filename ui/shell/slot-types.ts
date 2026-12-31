"use client"

import { createContext, useContext, type ComponentType, type ReactNode } from "react"

export interface AskSubmitSlot {
  readonly submit: (q: string) => void
  readonly pending: boolean
  readonly subscribe: (listener: () => void) => () => void
}

export interface AskRootViewSlot {
  readonly active: (params: URLSearchParams, pending: boolean) => boolean
  readonly View: ComponentType
}

export interface CollectSlot {
  readonly toggle: (itemId: string) => void
  readonly isCollected: (itemId: string) => boolean
  readonly count: number
  readonly subscribe: (listener: () => void) => () => void
}

export type ResultsFocusSlot = () => boolean

export interface CardBadgeSlot {
  readonly id: string
  readonly render: (itemId: string) => ReactNode
}

export interface InputAccessorySlot {
  readonly id: string
  readonly render: (props: {
    readonly value: string
    readonly setValue: (next: string) => void
    readonly focusInput: () => void
  }) => ReactNode
}

export interface LightboxTabSlot {
  readonly id: string
  readonly label: string
  readonly render: (itemId: string) => ReactNode
}

export interface ReadAloudSlot {
  readonly render: (props: { readonly subjectId: string; readonly kind: "ask" | "itemSummary" }) => ReactNode
}

export interface TopbarBadgeSlot {
  readonly id: string
  readonly render: () => ReactNode
}

export interface OverlaySlot {
  readonly id: string
  readonly render: () => ReactNode
}

export interface ResultsToolbarActionSlot {
  readonly id: string
  readonly render: () => ReactNode
}

export interface ShellSlots {
  readonly overlays: readonly OverlaySlot[]
  readonly rootViews: { readonly ask: AskRootViewSlot | null }
  readonly topbarBadges: readonly TopbarBadgeSlot[]
  readonly inputAccessories: readonly InputAccessorySlot[]
  readonly lightboxTabs: readonly LightboxTabSlot[]
  readonly resultsToolbarActions: readonly ResultsToolbarActionSlot[]
  readonly readAloud: ReadAloudSlot | null
  readonly collect: CollectSlot | null
  readonly cardBadges: readonly CardBadgeSlot[]
  readonly askSubmit: AskSubmitSlot | null
  readonly resultsFocus: ResultsFocusSlot | null
}

export const EMPTY_SLOTS: ShellSlots = {
  overlays: [],
  rootViews: { ask: null },
  topbarBadges: [],
  inputAccessories: [],
  lightboxTabs: [],
  resultsToolbarActions: [],
  readAloud: null,
  collect: null,
  cardBadges: [],
  askSubmit: null,
  resultsFocus: null,
}

export const SlotsContext = createContext<ShellSlots>(EMPTY_SLOTS)

export function useSlots(): ShellSlots {
  return useContext(SlotsContext)
}
