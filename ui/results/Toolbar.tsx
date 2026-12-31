"use client"

import { Segmented } from "../primitives/Segmented"
import { useSlots } from "../shell/slot-types"
import { RESULTS_STRINGS } from "../strings/results"
import type { Facets } from "./api"
import { normalizeEditions } from "./FacetRail"

export interface ToolbarProps {
  readonly facets: Facets | null
  readonly total?: number
  readonly view: "grid" | "list"
  readonly grouped: boolean
  readonly onView: (view: "grid" | "list") => void
  readonly onToggleGroup: () => void
}

export function countLine(facets: Facets, total?: number): string {
  const { chart, table } = facets.kinds
  let noun: string = RESULTS_STRINGS.nouns.both
  if (table === 0) noun = RESULTS_STRINGS.nouns.charts
  else if (chart === 0) noun = RESULTS_STRINGS.nouns.tables
  return RESULTS_STRINGS.toolbar.count(total ?? chart + table, noun, normalizeEditions(facets).length)
}

export function Toolbar({ facets, total, view, grouped, onView, onToggleGroup }: ToolbarProps) {
  const slots = useSlots()
  return (
    <fieldset aria-label={RESULTS_STRINGS.toolbar.label} className="m-0 min-w-0 border-0 p-0 mb-3 flex min-h-[36px] flex-wrap items-center gap-3">
      <p data-testid="result-count" className="m-0 mr-auto text-sm tabular-nums text-ink-2">
        {facets ? countLine(facets, total) : ""}
      </p>
      {slots.resultsToolbarActions.map((action) => (
        <span key={action.id}>{action.render()}</span>
      ))}
      <button
        type="button"
        aria-pressed={grouped}
        onClick={onToggleGroup}
        className={`inline-flex min-h-[28px] items-center rounded border px-3 text-sm font-medium ${
          grouped ? "border-accent bg-accent-soft text-accent-ink" : "border-control-border bg-surface text-ink hover:bg-surface-2"
        }`}
      >
        {RESULTS_STRINGS.toolbar.groupByReport}
      </button>
      <Segmented
        label={RESULTS_STRINGS.toolbar.view}
        value={view}
        options={[
          { value: "grid", label: RESULTS_STRINGS.toolbar.grid },
          { value: "list", label: RESULTS_STRINGS.toolbar.list },
        ]}
        onChange={onView}
      />
    </fieldset>
  )
}
