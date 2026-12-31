"use client"

import { useId, type ReactNode } from "react"

import { RESULTS_STRINGS } from "../strings/results"

export interface FacetOption {
  readonly section?: string
  readonly value: string
  readonly label: string
  readonly count: number
}

export interface FacetGroupProps {
  readonly legend: string
  readonly name: string
  readonly options: readonly FacetOption[]
  readonly selected: string | undefined
  readonly onSelect: (value: string | undefined) => void
  readonly children?: ReactNode
}

function FacetRadio({ name, label, count, checked, onChange }: { readonly name: string; readonly label: string; readonly count?: number; readonly checked: boolean; readonly onChange: () => void }) {
  const id = useId()
  return (
    <label htmlFor={id} className="flex min-h-[28px] cursor-pointer items-center gap-2 text-sm text-ink">
      <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
        <input id={id} type="radio" aria-label={count === undefined ? label : `${label} ${String(count)}`} name={name} checked={checked} onChange={onChange} className="h-6 w-6 accent-accent" />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count === undefined ? null : <span className="text-xs tabular-nums text-muted">{count}</span>}
    </label>
  )
}

function FacetOptions({ options, selected, onSelect, name }: Omit<FacetGroupProps, "legend">) {
  const sections = new Map<string, FacetOption[]>()
  for (const option of options) {
    const key = option.section ?? ""
    const group = sections.get(key)
    if (group) group.push(option)
    else sections.set(key, [option])
  }
  return Array.from(sections, ([label, group]) => {
    const radios = group.map((option) => (
      <FacetRadio key={option.value} name={name} label={option.label} count={option.count}
        checked={selected === option.value} onChange={() => { onSelect(option.value) }} />
    ))
    return label ? (
      <fieldset key={label} className="m-0 min-w-0 border-0 py-0 pl-2 pr-0">
        <legend className="p-0 text-xs text-muted">{label}</legend>
        {radios}
      </fieldset>
    ) : radios
  })
}

// Single-select per facet until multi-value filters exist (gap G4): an All option clears it.
export function FacetGroup({ legend, name, options, selected, onSelect, children }: FacetGroupProps) {
  const groupName = useId()
  return (
    <fieldset className="m-0 mb-4 min-w-0 border-0 p-0">
      <legend className="mb-1 p-0 text-xs font-medium text-muted">{legend}</legend>
      {children}
      <div data-facet={name}>
        <FacetRadio name={groupName} label={RESULTS_STRINGS.facets.all} checked={selected === undefined} onChange={() => { onSelect(undefined) }} />
        <FacetOptions name={groupName} options={options} selected={selected} onSelect={onSelect} />
      </div>
    </fieldset>
  )
}
