"use client"

import { useEffect, useState } from "react"
import { apiClient } from "../api/client"
import { Skeleton } from "../primitives/Skeleton"
import { ProblemMessage } from "../problems/ProblemMessage"
import { RESULTS_STRINGS } from "../strings/results"
import type { UrlParams } from "../url/params"
import { hasFilters } from "./chips"
import type { SearchController, SearchState } from "./search-controller"

const SKELETON_COUNT = 12

function statusLine(state: SearchState): string | null {
  if (state.hybridPending && state.source === "keyword") return RESULTS_STRINGS.keywordPending
  const reason = state.data?.meta.degradedReason
  return reason ? RESULTS_STRINGS.degraded[reason] : null
}

function coverageLine(state: SearchState): string | null {
  const coverage = state.data?.meta.coverage
  return coverage && coverage.vectorReady < coverage.total ? RESULTS_STRINGS.partialCoverage(coverage.total - coverage.vectorReady) : null
}

export function Skeletons() {
  return (
    <div aria-hidden="true" data-testid="results-skeleton" className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
      {Array.from({ length: SKELETON_COUNT }, (_, i) => (
        <div key={i} className="rounded border border-hairline bg-surface p-2">
          <Skeleton className="aspect-[4/3] w-full" />
          <Skeleton className="mt-2 h-10 w-full" />
          <Skeleton className="mt-1 h-4 w-2/3" />
        </div>
      ))}
    </div>
  )
}

function useNearestTitles(q: string | undefined, enabled: boolean): readonly string[] {
  const [titles, setTitles] = useState<readonly string[]>([])
  useEffect(() => {
    if (!enabled || !q) return
    const ctrl = new AbortController()
    apiClient
      .requestJson<{ readonly suggestions: readonly string[] }>(`/v1/search/suggest?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
      .then((res) => { setTitles(res.data.suggestions.slice(0, 5)) })
      .catch(() => { if (!ctrl.signal.aborted) setTitles([]) })
    return () => { ctrl.abort() }
  }, [q, enabled])
  return enabled ? titles : []
}

export function EmptyState({ params, onClearAll, onPickTitle }: {
  readonly params: UrlParams
  readonly onClearAll: () => void
  readonly onPickTitle: (title: string) => void
}) {
  const query = params.q?.trim() ?? ""
  const filtered = hasFilters(params)
  const titles = useNearestTitles(query || undefined, !filtered && query.length > 0)
  if (filtered) {
    return (
      <div data-testid="results-empty" className="py-8">
        <p className="m-0 mb-3 text-sm text-ink">{RESULTS_STRINGS.noResultsFiltered}</p>
        <button type="button" onClick={onClearAll} className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2">
          {RESULTS_STRINGS.searchAllReports}
        </button>
      </div>
    )
  }
  if (!query) {
    return (
      <div data-testid="empty-library" className="rounded-lg border border-hairline bg-surface px-6 py-10 text-center shadow-sh-1">
        <h2 className="m-0 text-lg font-semibold text-ink">{RESULTS_STRINGS.emptyLibrary.heading}</h2>
        <p className="mx-auto mb-5 mt-2 max-w-md text-sm text-muted">{RESULTS_STRINGS.emptyLibrary.body}</p>
        <a
          href="/sources"
          className="inline-flex min-h-[36px] items-center rounded bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:opacity-95"
        >
          {RESULTS_STRINGS.emptyLibrary.cta}
        </a>
      </div>
    )
  }
  return (
    <div data-testid="results-empty" className="py-8">
      <p className="m-0 mb-3 text-sm text-ink">{RESULTS_STRINGS.noResultsQuery(query)}</p>
      {titles.length > 0 ? (
        <>
          <h2 className="m-0 mb-1 text-xs font-medium text-muted">{RESULTS_STRINGS.nearestTitles}</h2>
          <ul className="m-0 list-none p-0">
            {titles.map((title) => (
              <li key={title}>
                <button type="button" onClick={() => { onPickTitle(title) }} className="min-h-[28px] text-sm text-accent-ink underline">
                  {title}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

export function ResultStatus({ state, controller }: { readonly state: SearchState; readonly controller: SearchController }) {
  const status = statusLine(state)
  const coverage = coverageLine(state)
  return (
    <>
      <div className="min-h-[40px] text-sm text-muted min-[701px]:min-h-[24px]" data-testid="results-status">
        {status ? <p className="m-0">{status}</p> : null}
        {coverage ? <p className="m-0">{coverage}</p> : null}
        {state.swapReady ? (
          <button
            type="button"
            onClick={() => {
              controller.applyPendingSwap()
              requestAnimationFrame(() => {
                const heading = document.getElementById("results-heading")
                const cell = document.querySelector<HTMLElement>('#results-grid [tabindex="0"]')
                ;(cell ?? heading)?.focus()
              })
            }}
            className="ml-2 inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink"
          >
            {RESULTS_STRINGS.updateResults}
          </button>
        ) : null}
      </div>
      {state.data?.meta.abstained && state.data.hits.length > 0 ? <h2 className="m-0 mb-2 text-base font-medium text-ink">{RESULTS_STRINGS.abstained}</h2> : null}
      {state.problem ? (
        <div className="mb-3">
          <ProblemMessage problem={state.problem} onAction={controller.retry} />
        </div>
      ) : null}
    </>
  )
}
