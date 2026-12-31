"use client"

import { useId } from "react"

export interface CheckboxProps {
  readonly label: string
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly disabled?: boolean
}

export function Checkbox({ label, checked, onChange, disabled }: CheckboxProps) {
  const id = useId()
  return (
    <label
      htmlFor={id}
      className="inline-flex min-h-[28px] cursor-pointer items-center gap-2 text-sm text-ink"
    >
      <span className="inline-flex h-6 w-6 items-center justify-center">
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => {
            onChange(e.target.checked)
          }}
          className="h-6 w-6 rounded-sm border border-control-border accent-accent"
        />
      </span>
      <span>{label}</span>
    </label>
  )
}

export interface RadioProps {
  readonly name: string
  readonly label: string
  readonly checked: boolean
  readonly onChange: () => void
  readonly disabled?: boolean
}

export function Radio({ name, label, checked, onChange, disabled }: RadioProps) {
  const id = useId()
  return (
    <label
      htmlFor={id}
      className="inline-flex min-h-[28px] cursor-pointer items-center gap-2 text-sm text-ink"
    >
      <span className="inline-flex h-6 w-6 items-center justify-center">
        <input
          id={id}
          type="radio"
          name={name}
          checked={checked}
          disabled={disabled}
          onChange={onChange}
          className="h-6 w-6 border border-control-border accent-accent"
        />
      </span>
      <span>{label}</span>
    </label>
  )
}

export interface SliderThumbProps {
  readonly label: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly valueText: string
  readonly onStep: (delta: number) => void
}

export function SliderThumb({
  label,
  value,
  min,
  max,
  valueText,
  onStep,
}: SliderThumbProps) {
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={valueText}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "ArrowUp") {
          e.preventDefault()
          onStep(1)
        } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
          e.preventDefault()
          onStep(-1)
        } else if (e.key === "Home") {
          e.preventDefault()
          onStep(min - value)
        } else if (e.key === "End") {
          e.preventDefault()
          onStep(max - value)
        }
      }}
      className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-pill border-2 border-accent bg-surface shadow-sh-1"
    />
  )
}
