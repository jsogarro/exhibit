"use client"

import { useEffect, useId, useState } from "react"

import { apiClient } from "../api/client"
import type { DocumentSummary } from "../documents/api"
import { RESULTS_STRINGS } from "../strings/results"
import type { Facets } from "./api"
import { FacetGroup } from "./FacetGroup"

export interface ReportFacetProps {
  readonly seriesByDocument?: ReadonlyMap<string, string>
  readonly documents: Facets["documents"]
  readonly selected: string | undefined
  readonly onSelect: (value: string | undefined) => void
}

export function useReportSeries() {
  const [series, setSeries] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    const ctrl = new AbortController()
    void apiClient.requestJson<{ data: DocumentSummary[] }>("/v1/library", { signal: ctrl.signal })
      .then(({ data }) => {
        if (!ctrl.signal.aborted) setSeries(new Map(data.data.flatMap((d) => d.seriesName ? [[d.id, d.seriesName] as const] : [])))
      }).catch(() => { /* The report radios remain available when library metadata is unavailable. */ })
    return () => { ctrl.abort() }
  }, [])
  return series
}

export function ReportFacet({ documents, selected, onSelect, seriesByDocument }: ReportFacetProps) {
  const [text, setText] = useState("")
  const searchId = useId()
  const needle = text.trim().toLowerCase()
  const options = documents
    .map((d) => ({ value: d.id, label: d.title ?? RESULTS_STRINGS.facets.report, count: d.count, section: seriesByDocument?.get(d.id) }))
    .filter((option) => option.value === selected || option.label.toLowerCase().includes(needle))
  return (
    <FacetGroup legend={RESULTS_STRINGS.facets.report} name="doc" options={options} selected={selected} onSelect={onSelect}>
      <label htmlFor={searchId} className="sr-only">{RESULTS_STRINGS.facets.reportSearch}</label>
      <input
        id={searchId}
        type="search"
        value={text}
        placeholder={RESULTS_STRINGS.facets.reportSearch}
        onChange={(e) => { setText(e.target.value) }}
        className="mb-1 min-h-[28px] w-full rounded border border-control-border bg-surface px-2 text-sm text-ink placeholder:text-muted"
      />
    </FacetGroup>
  )
}
