"use client"

import { SHELL_STRINGS } from "../strings/shell"

export interface SuggestListProps {
  readonly id: string
  readonly suggestions: readonly string[]
  readonly activeIndex: number
  readonly optionIdPrefix: string
  readonly onSelect: (value: string) => void
  readonly onHover: (index: number) => void
}

export function SuggestList({
  id,
  suggestions,
  activeIndex,
  optionIdPrefix,
  onSelect,
  onHover,
}: SuggestListProps) {
  if (suggestions.length === 0) {
    return null
  }

  return (
    <div
      id={id}
      role="listbox"
      aria-label={SHELL_STRINGS.queryBox.suggestionsLabel}
      className="absolute left-0 right-0 top-full z-30 mt-1.5 rounded-lg border border-hairline bg-surface p-1.5 shadow-sh-3"
    >
      {suggestions.map((item, idx) => {
        const selected = idx === activeIndex
        return (
          <div
            key={`${item}-${String(idx)}`}
            id={`${optionIdPrefix}-${String(idx)}`}
            role="option"
            tabIndex={-1}
            aria-selected={selected}
            onMouseDown={(e) => {
              e.preventDefault()
              onSelect(item)
            }}
            onMouseEnter={() => {
              onHover(idx)
            }}
            className={`flex min-h-[32px] cursor-pointer items-center rounded-sm px-3 py-1.5 text-sm ${
              selected ? "bg-accent-soft text-accent-ink" : "text-ink hover:bg-surface-2"
            }`}
          >
            {item}
          </div>
        )
      })}
    </div>
  )
}
