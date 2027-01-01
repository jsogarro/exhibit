import { CHAT_STRINGS } from "../strings/chat"
import type { ChatCapabilities, ChatReadinessState, TurnState } from "./types"

const ACK_STORAGE_KEY = "exhibit.chat.acknowledgedDestinationFingerprint"

export function formatMicrosUsd(micros: number): string {
  if (micros <= 0) return "$0.00"
  const usd = micros / 1_000_000
  if (usd < 0.0001) return "<$0.0001"
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(2)}`
}

export function isActiveTurnState(state: TurnState): boolean {
  return state === "queued" || state === "running"
}

export interface ReadinessDescription {
  readonly title: string
  readonly detail: string
  readonly showSearchLink: boolean
}

const READINESS_BY_STATE: Readonly<Record<Exclude<ChatReadinessState, "ready">, ReadinessDescription>> = {
  unavailable: {
    title: CHAT_STRINGS.readiness.unavailableTitle,
    detail: CHAT_STRINGS.readiness.unavailableDetail,
    showSearchLink: true,
  },
  half_configured: {
    title: CHAT_STRINGS.readiness.halfConfiguredTitle,
    detail: CHAT_STRINGS.readiness.halfConfiguredDetail,
    showSearchLink: true,
  },
  blocked_privacy: {
    title: CHAT_STRINGS.readiness.blockedPrivacyTitle,
    detail: CHAT_STRINGS.readiness.blockedPrivacyDetail,
    showSearchLink: true,
  },
  missing_proof: {
    title: CHAT_STRINGS.readiness.missingProofTitle,
    detail: CHAT_STRINGS.readiness.missingProofDetail,
    showSearchLink: true,
  },
  missing_key: {
    title: CHAT_STRINGS.readiness.missingKeyTitle,
    detail: CHAT_STRINGS.readiness.missingKeyDetail,
    showSearchLink: true,
  },
  budget_unconfigured: {
    title: CHAT_STRINGS.readiness.budgetUnconfiguredTitle,
    detail: CHAT_STRINGS.readiness.budgetUnconfiguredDetail,
    showSearchLink: true,
  },
  budget_exhausted: {
    title: CHAT_STRINGS.readiness.budgetExhaustedTitle,
    detail: CHAT_STRINGS.readiness.budgetExhaustedDetail,
    showSearchLink: true,
  },
}

export function describeReadiness(cap: ChatCapabilities): ReadinessDescription {
  if (cap.ready) {
    return cap.routeLocality === "local"
      ? {
          title: CHAT_STRINGS.readiness.readyLocalTitle,
          detail: CHAT_STRINGS.readiness.readyLocalDetail,
          showSearchLink: false,
        }
      : {
          title: CHAT_STRINGS.readiness.readyRemoteTitle,
          detail: CHAT_STRINGS.readiness.readyRemoteDetail,
          showSearchLink: false,
        }
  }
  if (cap.state === "ready") {
    return READINESS_BY_STATE.unavailable
  }
  return READINESS_BY_STATE[cap.state]
}

const PROGRESS_LABELS: Readonly<Record<string, string>> = {
  "ask.started": CHAT_STRINGS.progress.started,
  "ask.searching": CHAT_STRINGS.progress.searching,
  "ask.planning": CHAT_STRINGS.progress.planning,
  "ask.writing": CHAT_STRINGS.progress.writing,
  "ask.completed": CHAT_STRINGS.progress.completed,
  "ask.abstained": CHAT_STRINGS.progress.abstained,
  "ask.failed": CHAT_STRINGS.progress.failed,
  "job.succeeded": CHAT_STRINGS.progress.completed,
  "job.failed": CHAT_STRINGS.progress.failed,
  "job.dead": CHAT_STRINGS.progress.failed,
  "job.canceled": CHAT_STRINGS.progress.canceled,
}

export function describeProgressStage(stage: string): string {
  return PROGRESS_LABELS[stage] ?? CHAT_STRINGS.progress.default
}

export function readAcknowledgedDestination(storage?: Pick<Storage, "getItem"> | null): string | null {
  try {
    const store = storage ?? (typeof window === "undefined" ? null : window.localStorage)
    return store?.getItem(ACK_STORAGE_KEY) ?? null
  } catch {
    // Privacy-mode or restricted browsers deny localStorage access; fail closed so disclosure re-prompts.
    return null
  }
}

export function saveAcknowledgedDestination(
  fingerprint: string,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window === "undefined" ? null : window.localStorage)
    store?.setItem(ACK_STORAGE_KEY, fingerprint)
  } catch {
    // Ignore storage quota or privacy-mode errors; caller keeps in-memory state.
  }
}

export function needsDestinationAck(cap: ChatCapabilities | null, ackedFingerprint: string | null): boolean {
  if (!cap?.ready || cap.disclosure.destinationKind !== "remote") return false
  return ackedFingerprint !== cap.disclosure.destinationFingerprint
}

export function isDestinationChanged(cap: ChatCapabilities | null, ackedFingerprint: string | null): boolean {
  if (!cap?.ready || cap.disclosure.destinationKind !== "remote") return false
  return ackedFingerprint !== null && ackedFingerprint !== cap.disclosure.destinationFingerprint
}
