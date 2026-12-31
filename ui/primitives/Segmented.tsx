"use client"

import { useId } from "react"

export interface SegmentedOption<T extends string> {
  readonly value: T
  readonly label: string
}

export interface SegmentedProps<T extends string> {
  readonly label: string
  readonly options: readonly SegmentedOption<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly className?: string
}

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: SegmentedProps<T>) {
  const groupName = useId()

  return (
    <fieldset
      className={`m-0 inline-flex items-center gap-0.5 rounded border border-control-border bg-canvas-sunk p-0.5 ${className ?? ""}`}
    >
      <legend className="sr-only">{label}</legend>
      {options.map((opt) => {
        const checked = opt.value === value
        return (
          <label
            key={opt.value}
            className={`relative inline-flex min-h-[28px] min-w-[28px] cursor-pointer items-center justify-center rounded-sm px-3 text-sm font-medium ${
              checked
                ? "bg-surface text-ink shadow-sh-1"
                : "bg-transparent text-muted hover:text-ink"
            }`}
          >
            <input
              type="radio"
              name={groupName}
              value={opt.value}
              checked={checked}
              onChange={() => {
                onChange(opt.value)
              }}
              className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none rounded-sm border-0 bg-transparent"
            />
            <span className="pointer-events-none">{opt.label}</span>
          </label>
        )
      })}
    </fieldset>
  )
}
