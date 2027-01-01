"use client"

import { CHAT_STRINGS } from "../strings/chat"
import { buildSearchString } from "../url/params"
import {
  describeReadiness,
  formatMicrosUsd,
  isDestinationChanged,
  needsDestinationAck,
} from "./format"
import type { ChatCapabilities } from "./types"

export interface ChatCapabilityBarProps {
  readonly capabilities: ChatCapabilities | null
  readonly acknowledgedFingerprint: string | null
  readonly draftQuestion: string
  readonly threadSettledCostMicros: number
  readonly onAcknowledgeDestination: (fingerprint: string) => void
}

function localSearchHref(draft: string): string {
  const trimmed = draft.trim()
  return trimmed ? `/?${buildSearchString({ q: trimmed })}` : "/"
}

function formatLimit(billable: boolean, micros: number | null): string {
  return billable && micros !== null ? formatMicrosUsd(micros) : "$0.00"
}

function RemoteDisclosureCard(props: {
  readonly capabilities: ChatCapabilities
  readonly changed: boolean
  readonly onAcknowledge: (fingerprint: string) => void
}) {
  const { capabilities, changed, onAcknowledge } = props
  return (
    <section
      data-testid="chat-remote-disclosure"
      className="flex flex-col gap-2 rounded-lg border border-accent bg-accent-soft px-4 py-3 text-sm text-ink"
    >
      <p className="m-0 font-semibold text-accent-ink">
        {changed
          ? CHAT_STRINGS.disclosure.changedRemoteHeading
          : CHAT_STRINGS.disclosure.firstRemoteHeading}
      </p>
      <p className="m-0 text-xs text-ink-2">
        <strong>{CHAT_STRINGS.disclosure.destinationLabel}</strong>{" "}
        {capabilities.disclosure.destinationOrigin ?? "Configured remote endpoint"}
      </p>
      <p className="m-0 text-xs text-ink-2">
        <strong>{CHAT_STRINGS.disclosure.sendsLabel}</strong> {CHAT_STRINGS.disclosure.sendsValue}
      </p>
      <p className="m-0 text-xs text-ink-2">
        <strong>{CHAT_STRINGS.disclosure.staysLocalLabel}</strong> {CHAT_STRINGS.disclosure.staysLocalValue}
      </p>
      <div className="pt-1">
        <button
          type="button"
          onClick={() => { onAcknowledge(capabilities.disclosure.destinationFingerprint) }}
          className="chat-pressable inline-flex min-h-[36px] items-center rounded bg-accent px-3.5 text-sm font-medium text-on-accent hover:bg-accent-hover"
        >
          {CHAT_STRINGS.disclosure.acknowledgeButton}
        </button>
      </div>
    </section>
  )
}

export function ChatCapabilityBar(props: ChatCapabilityBarProps) {
  const { capabilities, acknowledgedFingerprint, draftQuestion, threadSettledCostMicros } = props
  if (!capabilities) return null

  const readiness = describeReadiness(capabilities)
  if (!capabilities.ready) {
    return (
      <section
        data-testid="chat-readiness-blocked"
        role="status"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn bg-warn-soft px-4 py-3 text-sm text-ink"
      >
        <div className="min-w-0 flex-1">
          <p className="m-0 font-semibold text-ink">{readiness.title}</p>
          <p className="m-0 mt-0.5 text-ink-2">{readiness.detail}</p>
        </div>
        {readiness.showSearchLink ? (
          <a
            href={localSearchHref(draftQuestion)}
            className="chat-pressable inline-flex min-h-[34px] shrink-0 items-center rounded bg-accent px-3.5 text-sm font-medium text-on-accent hover:bg-accent-hover"
          >
            {CHAT_STRINGS.readiness.localSearchAction}
          </a>
        ) : null}
      </section>
    )
  }

  const maxTurn = formatLimit(capabilities.limits.billable, capabilities.limits.turnLimitMicros)
  const maxThread = formatLimit(capabilities.limits.billable, capabilities.limits.threadLimitMicros)
  const needsAck = needsDestinationAck(capabilities, acknowledgedFingerprint)

  return (
    <div className="flex flex-col gap-2.5">
      <section
        data-testid="chat-capability-summary"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-surface-2 px-3.5 py-2 text-xs text-ink-2"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold text-ink">{readiness.title}</span>
          {capabilities.disclosure.destinationOrigin ? (
            <span>· {capabilities.disclosure.destinationOrigin}</span>
          ) : null}
          <span>· {CHAT_STRINGS.disclosure.privacyLabel} {capabilities.disclosure.privacyLevel}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
          <span>Max turn: {maxTurn}</span>
          <span>Thread limit: {maxThread}</span>
          {threadSettledCostMicros > 0 ? <span>Spent: {formatMicrosUsd(threadSettledCostMicros)}</span> : null}
        </div>
      </section>

      {needsAck ? (
        <RemoteDisclosureCard
          capabilities={capabilities}
          changed={isDestinationChanged(capabilities, acknowledgedFingerprint)}
          onAcknowledge={props.onAcknowledgeDestination}
        />
      ) : null}
    </div>
  )
}
