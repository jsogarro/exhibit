"use client"

import { useId, useState, type ReactNode } from "react"

export interface DisclosureProps {
  readonly summary: string
  readonly defaultOpen?: boolean
  readonly children: ReactNode
  readonly className?: string
}

export function Disclosure({ summary, defaultOpen = false, children, className }: DisclosureProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((prev) => !prev)
        }}
        className="inline-flex min-h-[28px] items-center gap-1.5 rounded px-1.5 text-sm font-medium text-muted hover:text-ink"
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>{summary}</span>
      </button>
      {open ? (
        <div id={panelId} className="mt-2 rounded bg-canvas-sunk p-3 text-sm text-ink-2">
          {children}
        </div>
      ) : null}
    </div>
  )
}
