"use client"

import { useId, useRef, type CSSProperties } from "react"

import { SliderThumb } from "../primitives/Controls"
import { RESULTS_STRINGS } from "../strings/results"
import { formatEdition } from "./caption"

export interface EditionRangePatch {
  readonly from?: string
  readonly to?: string
}

export interface EditionRangeProps {
  readonly editions: readonly string[]
  readonly from: string | undefined
  readonly to: string | undefined
  readonly onChange: (patch: EditionRangePatch) => void
}

function indexOfEdition(editions: readonly string[], value: string | undefined, fallback: number): number {
  const found = value === undefined ? -1 : editions.indexOf(value)
  return found === -1 ? fallback : found
}

// Two sliders and two selects over the same editions. The full range is "no filter", so only a narrowed end is emitted.
export function EditionRange({ editions, from, to, onChange }: EditionRangeProps) {
  const fromId = useId()
  const toId = useId()
  const trackRef = useRef<HTMLDivElement | null>(null)
  const last = Math.max(editions.length - 1, 0)
  const fromIndex = indexOfEdition(editions, from, 0)
  const toIndex = indexOfEdition(editions, to, last)

  const emit = (nextFrom: number, nextTo: number): void => {
    onChange({
      ...(nextFrom > 0 ? { from: editions[nextFrom] } : {}),
      ...(nextTo < last ? { to: editions[nextTo] } : {}),
    })
  }
  const moveFrom = (index: number, force: boolean): void => {
    const next = Math.min(Math.max(index, 0), toIndex)
    if (force || next !== fromIndex) emit(next, toIndex)
  }
  const moveTo = (index: number, force: boolean): void => {
    const next = Math.max(Math.min(index, last), fromIndex)
    if (force || next !== toIndex) emit(fromIndex, next)
  }
  const percent = (index: number): number => (last === 0 ? 0 : (index / last) * 100)
  const text = (index: number): string => formatEdition(editions[index]) ?? ""

  const pointerIndex = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return 0
    return Math.round(Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1) * last)
  }
  const dragTo = (clientX: number): void => {
    const index = pointerIndex(clientX)
    if (Math.abs(index - fromIndex) <= Math.abs(index - toIndex) && index <= toIndex) moveFrom(index, false)
    else moveTo(index, false)
  }

  const optionList = editions.map((period) => (
    <option key={period} value={period}>
      {text(editions.indexOf(period))}
    </option>
  ))

  // D150: style props may only set custom properties; the classes below read them.
  const positions = {
    "--from": `${String(percent(fromIndex))}%`,
    "--to": `${String(percent(toIndex))}%`,
    "--to-rest": `${String(100 - percent(toIndex))}%`,
  } as CSSProperties

  return (
    <div>
      <div
        ref={trackRef}
        style={positions}
        className="relative mx-3 my-3 h-6"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId)
          dragTo(event.clientX)
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) dragTo(event.clientX)
        }}
      >
        <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-pill bg-canvas-sunk" />
        <div className="absolute left-[var(--from)] right-[var(--to-rest)] top-1/2 h-1 -translate-y-1/2 rounded-pill bg-accent" />
        <div className="absolute left-[var(--from)] top-0 -translate-x-1/2">
          <SliderThumb label={RESULTS_STRINGS.facets.fromThumb} value={fromIndex} min={0} max={last} valueText={text(fromIndex)} onStep={(delta) => { moveFrom(fromIndex + delta, false) }} />
        </div>
        <div className="absolute left-[var(--to)] top-0 -translate-x-1/2">
          <SliderThumb label={RESULTS_STRINGS.facets.toThumb} value={toIndex} min={0} max={last} valueText={text(toIndex)} onStep={(delta) => { moveTo(toIndex + delta, false) }} />
        </div>
      </div>
      <div className="flex items-center gap-2 text-sm">
        <label htmlFor={fromId} className="sr-only">{RESULTS_STRINGS.facets.from}</label>
        <select id={fromId} value={editions[fromIndex]} onChange={(e) => { moveFrom(indexOfEdition(editions, e.target.value, 0), true) }} className="min-h-[28px] min-w-0 flex-1 rounded border border-control-border bg-surface px-1 text-ink">
          {optionList}
        </select>
        <span aria-hidden="true" className="text-muted">–</span>
        <label htmlFor={toId} className="sr-only">{RESULTS_STRINGS.facets.to}</label>
        <select id={toId} value={editions[toIndex]} onChange={(e) => { moveTo(indexOfEdition(editions, e.target.value, last), true) }} className="min-h-[28px] min-w-0 flex-1 rounded border border-control-border bg-surface px-1 text-ink">
          {optionList}
        </select>
      </div>
    </div>
  )
}
