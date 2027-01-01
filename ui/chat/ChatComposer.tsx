"use client"

import { useId, type RefObject } from "react"

import { CHAT_STRINGS } from "../strings/chat"

export interface ChatComposerProps {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>
  readonly draft: string
  readonly canSend: boolean
  readonly sending: boolean
  readonly onChange: (next: string) => void
  readonly onSubmit: () => void
}

export function ChatComposer({ inputRef, draft, canSend, sending, onChange, onSubmit }: ChatComposerProps) {
  const composerId = useId()
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit()
      }}
      className="flex flex-col gap-2 rounded-lg border border-hairline bg-surface p-3.5 shadow-sh-1"
    >
      <label htmlFor={composerId} className="text-xs font-medium text-ink-2">
        {CHAT_STRINGS.composer.label}
      </label>
      <textarea
        ref={inputRef}
        id={composerId}
        rows={3}
        value={draft}
        onChange={(e) => { onChange(e.target.value) }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            onSubmit()
          }
        }}
        placeholder={CHAT_STRINGS.composer.placeholder}
        className="w-full resize-y rounded border border-control-border bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted">{CHAT_STRINGS.composer.hint}</span>
        <button
          type="submit"
          disabled={!canSend}
          className="chat-pressable inline-flex min-h-[38px] min-w-[84px] items-center justify-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {sending ? CHAT_STRINGS.composer.sending : CHAT_STRINGS.composer.send}
        </button>
      </div>
    </form>
  )
}
