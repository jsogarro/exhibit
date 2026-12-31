"use client"

import { useEffect, useRef } from "react"

import { RESULTS_STRINGS } from "../strings/results"

export interface FilterChip {
  readonly id: string
  readonly label: string
  readonly remove: () => void
}

export interface FilterChipsProps {
  readonly chips: readonly FilterChip[]
  readonly onClearAll: () => void
}

// Focus after removal goes to the next chip, else the previous one, else the list heading (WCAG focus-after-removal).
export function FilterChips({ chips, onClearAll }: FilterChipsProps) {
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>())
  const focusAfter = useRef<{ readonly index: number } | null>(null)

  useEffect(() => {
    const target = focusAfter.current
    if (!target) return
    focusAfter.current = null
    const next = chips.at(target.index) ?? chips.at(-1)
    const button = next ? buttonRefs.current.get(next.id) : undefined
    ;(button ?? headingRef.current)?.focus()
  }, [chips])

  return (
    <div data-testid="filter-chips" className="min-h-[32px]">
      <h2 ref={headingRef} tabIndex={-1} className="sr-only">
        {RESULTS_STRINGS.chips.label}
      </h2>
      {chips.length > 0 ? (
        <ul className="m-0 flex list-none items-center gap-2 overflow-x-auto p-0 md:flex-wrap">
          {chips.map((chip, index) => (
            <li key={chip.id} className="inline-flex shrink-0 items-center rounded-pill border border-hairline-strong bg-accent-soft text-sm text-accent-ink">
              <span className="py-0.5 pl-3 pr-1">{chip.label}</span>
              <button
                type="button"
                aria-label={RESULTS_STRINGS.chips.remove(chip.label)}
                ref={(el) => {
                  if (el) buttonRefs.current.set(chip.id, el)
                  else buttonRefs.current.delete(chip.id)
                }}
                onClick={() => {
                  focusAfter.current = { index }
                  chip.remove()
                }}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-pill px-2 hover:bg-surface-2 min-[701px]:min-h-[28px] min-[701px]:min-w-[28px]"
              >
                <svg aria-hidden="true" viewBox="0 0 12 12" className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M2 2l8 8M10 2l-8 8" />
                </svg>
              </button>
            </li>
          ))}
          <li className="shrink-0">
            <button
              type="button"
              onClick={() => {
                focusAfter.current = { index: 0 }
                onClearAll()
              }}
              className="inline-flex min-h-[28px] items-center rounded px-2 text-sm text-muted underline hover:text-ink"
            >
              {RESULTS_STRINGS.chips.clearAll}
            </button>
          </li>
        </ul>
      ) : null}
    </div>
  )
}
