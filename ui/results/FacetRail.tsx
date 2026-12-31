"use client"

import { RESULTS_STRINGS } from "../strings/results"
import type { UrlParams } from "../url/params"
import type { Facets } from "./api"
import { EditionRange, type EditionRangePatch } from "./EditionRange"
import { FacetGroup } from "./FacetGroup"
import { ReportFacet } from "./ReportFacet"

export type FacetKey = "kind" | "publisher" | "series" | "doc" | "from" | "to" | "includeUndated"
export type FacetPatch = { readonly [K in FacetKey]?: UrlParams[K] }

export interface FacetRailProps {
  readonly seriesByDocument?: ReadonlyMap<string, string>
  readonly facets: Facets
  readonly params: Pick<UrlParams, FacetKey>
  readonly onChange: (patch: FacetPatch) => void
}

export function normalizeEditions(facets: Facets): string[] {
  return [...new Set(facets.editions.map((e) => e.period.slice(0, 7)))].toSorted()
}

// Counts come straight from the response's facets (the whole filter), never from the page in hand.
export function FacetRail({ facets, params, onChange, seriesByDocument }: FacetRailProps) {
  const strings = RESULTS_STRINGS.facets
  const series = params.publisher ? facets.series.filter((s) => s.publisherId === params.publisher) : facets.series
  const editions = normalizeEditions(facets)
  const onRange = (patch: EditionRangePatch): void => {
    onChange({ from: patch.from, to: patch.to, includeUndated: undefined })
  }
  return (
    <div>
      <FacetGroup
        legend={strings.type}
        name="kind"
        selected={params.kind}
        options={[
          { value: "chart", label: strings.charts, count: facets.kinds.chart },
          { value: "table", label: strings.tables, count: facets.kinds.table },
        ]}
        onSelect={(value) => { onChange({ kind: value === "chart" || value === "table" ? value : undefined }) }}
      />
      <FacetGroup
        legend={strings.publisher}
        name="publisher"
        selected={params.publisher}
        options={facets.publishers.map((p) => ({ value: p.id, label: p.name, count: p.count }))}
        onSelect={(value) => { onChange({ publisher: value, series: undefined }) }}
      />
      <FacetGroup
        legend={strings.series}
        name="series"
        selected={params.series}
        options={series.map((s) => ({ value: s.id, label: s.name, count: s.count, section: facets.publishers.find((p) => p.id === s.publisherId)?.name }))}
        onSelect={(value) => { onChange({ series: value }) }}
      />
      <ReportFacet seriesByDocument={seriesByDocument} documents={facets.documents} selected={params.doc} onSelect={(value) => { onChange({ doc: value }) }} />
      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="mb-1 p-0 text-xs font-medium text-muted">{strings.edition}</legend>
        {editions.length > 0 ? <EditionRange editions={editions} from={params.from} to={params.to} onChange={onRange} /> : null}
      </fieldset>
    </div>
  )
}
