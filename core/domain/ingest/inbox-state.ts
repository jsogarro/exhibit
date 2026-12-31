export const INBOX_STATES = [
  "receiving",
  "hashing",
  "needs_approval",
  "queued",
  "ingesting",
  "ready",
  "duplicate",
  "rejected",
  "failed",
  "canceled",
  "expired",
] as const

export type InboxState = (typeof INBOX_STATES)[number]

export const TERMINAL_INBOX_STATES = [
  "ready",
  "duplicate",
  "failed",
  "rejected",
  "canceled",
  "expired",
] as const

export type TerminalInboxState = (typeof TERMINAL_INBOX_STATES)[number]

const TERMINAL_SET = new Set<string>(TERMINAL_INBOX_STATES)

export const LIVE_INBOX_STATES: ReadonlySet<InboxState> = new Set<InboxState>([
  "receiving",
  "hashing",
  "needs_approval",
  "queued",
  "ingesting",
])

export function isTerminalInboxState(state: InboxState): state is TerminalInboxState {
  return TERMINAL_SET.has(state)
}

export function nextReservationForState(
  nextState: InboxState,
  current: { readonly reservedBytes: number; readonly writtenBytes: number },
): { readonly reservedBytes: number; readonly writtenBytes: number } {
  if (isTerminalInboxState(nextState)) {
    return { reservedBytes: 0, writtenBytes: 0 }
  }
  return current
}
