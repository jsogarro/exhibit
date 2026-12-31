export interface ShortcutState {
  readonly pendingPrefix: "g" | null
  readonly prefixStartedAtMs: number | null
}

export type ShortcutAction =
  | { readonly type: "focus-query" }
  | { readonly type: "open-shortcuts" }
  | { readonly type: "navigate"; readonly href: string }

export interface ShortcutKeyInput {
  readonly key: string
  readonly nowMs: number
  readonly enabled: boolean
  readonly inTextField: boolean
  readonly modalOpen: boolean
}

export interface ShortcutTransition {
  readonly state: ShortcutState
  readonly action: ShortcutAction | null
}

export const G_SEQUENCE_WINDOW_MS = 1000

const CLEARED_STATE: ShortcutState = { pendingPrefix: null, prefixStartedAtMs: null }

const GO_TARGETS: Readonly<Record<string, string>> = {
  h: "/",
  l: "/library",
  s: "/sources",
}

export function createInitialShortcutState(): ShortcutState {
  return CLEARED_STATE
}

function resolvePendingG(state: ShortcutState, lower: string, nowMs: number): ShortcutTransition | null {
  if (state.pendingPrefix !== "g" || state.prefixStartedAtMs === null) {
    return null
  }
  const withinWindow = nowMs - state.prefixStartedAtMs <= G_SEQUENCE_WINDOW_MS
  const target = withinWindow ? GO_TARGETS[lower] : undefined
  if (target) {
    return { state: CLEARED_STATE, action: { type: "navigate", href: target } }
  }
  return lower === "g" ? null : { state: CLEARED_STATE, action: null }
}

export function reduceShortcutKey(
  state: ShortcutState,
  input: ShortcutKeyInput,
): ShortcutTransition {
  if (!input.enabled || input.inTextField) {
    return { state: CLEARED_STATE, action: null }
  }
  if (input.key === "?") {
    return { state: CLEARED_STATE, action: { type: "open-shortcuts" } }
  }
  if (input.modalOpen) {
    return { state: CLEARED_STATE, action: null }
  }

  const lower = input.key.toLowerCase()
  const pendingResult = resolvePendingG(state, lower, input.nowMs)
  if (pendingResult) return pendingResult

  if (input.key === "/") {
    return { state: CLEARED_STATE, action: { type: "focus-query" } }
  }
  if (lower === "g") {
    return { state: { pendingPrefix: "g", prefixStartedAtMs: input.nowMs }, action: null }
  }
  return { state: CLEARED_STATE, action: null }
}
