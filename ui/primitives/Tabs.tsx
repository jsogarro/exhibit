"use client"

import { useId, useRef, type ReactNode } from "react"

export interface TabItem {
  readonly id: string
  readonly label: string
  readonly content: ReactNode
}

export interface TabsProps {
  readonly label: string
  readonly tabs: readonly TabItem[]
  readonly activeId: string
  readonly onChange: (id: string) => void
}

export function Tabs({ label, tabs, activeId, onChange }: TabsProps) {
  const baseId = useId()
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([])

  const moveFocus = (nextIdx: number): void => {
    const target = tabs.at(nextIdx)
    if (!target) return
    onChange(target.id)
    btnRefs.current[nextIdx]?.focus()
  }

  return (
    <div>
      <div role="tablist" aria-label={label} className="flex gap-1 border-b border-hairline">
        {tabs.map((tab, idx) => {
          const selected = tab.id === activeId
          return (
            <button
              key={tab.id}
              ref={(el) => {
                btnRefs.current[idx] = el
              }}
              id={`${baseId}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => {
                onChange(tab.id)
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") {
                  e.preventDefault()
                  moveFocus((idx + 1) % tabs.length)
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault()
                  moveFocus((idx - 1 + tabs.length) % tabs.length)
                } else if (e.key === "Home") {
                  e.preventDefault()
                  moveFocus(0)
                } else if (e.key === "End") {
                  e.preventDefault()
                  moveFocus(tabs.length - 1)
                }
              }}
              className={`-mb-px inline-flex min-h-[34px] items-center border-b-2 px-3 py-2 text-sm font-medium ${
                selected
                  ? "border-accent text-ink"
                  : "border-transparent text-muted hover:text-ink"
              }`}
            >
              {tab.label}
            </button>
          )
        })}
      </div>
      {tabs.map((tab) => {
        const selected = tab.id === activeId
        return (
          <div
            key={tab.id}
            id={`${baseId}-panel-${tab.id}`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-${tab.id}`}
            hidden={!selected}
            className="pt-4"
          >
            {selected ? tab.content : null}
          </div>
        )
      })}
    </div>
  )
}
