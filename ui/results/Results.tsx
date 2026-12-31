"use client"

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { Dialog } from "../primitives/Dialog"
import { useToast } from "../primitives/Toast"
import { QueryBox } from "../search/QueryBox"
import { RESULTS_STRINGS } from "../strings/results"
import type { UrlParams } from "../url/params"
import type { UrlState } from "../url/use-url-state"
import { chipSpecs, withoutAllChips, withoutChip } from "./chips"
import { FacetRail, type FacetPatch } from "./FacetRail"
import { FilterChips } from "./FilterChips"
import { focusCard } from "./focus"
import { useReportSeries } from "./ReportFacet"
import { ResultRegion } from "./ResultRegion"
import { createSearchController, type SearchController } from "./search-controller"
import type { ResultData } from "./search-state"
import { countLine } from "./Toolbar"
import { useResultsFlow } from "./use-results-flow"

function useSheetKeys(open: boolean) {
  const done = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const dialog = done.current?.closest("dialog")
    if (!open || !dialog) return
    const first = dialog.querySelector("button")
    const wrap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return
      const end = event.shiftKey ? first : done.current
      const start = event.shiftKey ? done.current : first
      if (event.target === end && start) {
        event.preventDefault()
        start.focus()
      }
    }
    dialog.addEventListener("keydown", wrap)
    return () => { dialog.removeEventListener("keydown", wrap) }
  }, [open])
  return done
}

function focusFinalPage(data: ResultData, added: number) {
  if (data.nextCursor) return
  const firstNew = data.hits.at(-added)
  if (firstNew) requestAnimationFrame(() => { focusCard(firstNew.itemId) })
}

function useResultAnnouncements(controller: SearchController) {
  const { announce } = useToast()
  useEffect(() => {
    let last = controller.getState()
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = controller.subscribe(() => {
      const next = controller.getState()
      const data = next.data
      if (!data) return
      if (next.swapReady && !last.swapReady) {
        clearTimeout(timer)
        announce(RESULTS_STRINGS.betterRankingReady)
      }
      if (next.added && last.data !== data) {
        announce(RESULTS_STRINGS.added(next.added))
        focusFinalPage(data, next.added)
      }
      if (next.resultVersion !== last.resultVersion) {
        clearTimeout(timer)
        const line = countLine(data.facets, data.meta.total?.value)
        if (next.source === "keyword") timer = setTimeout(() => {
          if (!controller.getState().swapReady && !controller.getState().hybridPending) announce(line)
        }, 1000)
        else announce(line)
      }
      last = next
    })
    return () => { clearTimeout(timer); unsubscribe() }
  }, [controller, announce])
}

export function Results({ params, write, initialEmptyLibrary = false }: { readonly params: UrlParams; readonly write: UrlState["write"]; readonly initialEmptyLibrary?: boolean }) {
  const [controller] = useState(() => createSearchController())
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const flow = useResultsFlow({ params, write, controller })
  useLayoutEffect(() => controller.onSettled(flow.settleTyped), [controller, flow.settleTyped])
  useEffect(() => () => { controller.dispose() }, [controller])
  useResultAnnouncements(controller)
  useEffect(() => { document.title = RESULTS_STRINGS.pageTitle }, [])
  const [sheetOpen, setSheetOpen] = useState(false)
  const doneButton = useSheetKeys(sheetOpen)
  const [draft, setDraft] = useState<FacetPatch>({})
  const data = state.data
  const seriesByDocument = useReportSeries()
  const chips = chipSpecs(params, data?.facets ?? null)
  const applyFacet = (patch: FacetPatch) => { flow.change({ ...params, ...patch }, "filter") }
  return (
    <div>
      <h1 id="results-heading" tabIndex={-1} className="sr-only">{RESULTS_STRINGS.heading}</h1>
      <div className="mb-4 flex items-center gap-3 [&>search]:min-w-0" onChange={(event) => {
        if (event.target === inputRef.current) flow.onTyping(inputRef.current.value)
      }}>
        <QueryBox key={flow.boxKey} inputRef={inputRef} initialValue={params.q ?? ""} onNavigate={flow.onEnterUrl} />
        <button
          type="button"
          onClick={() => { setDraft({}); setSheetOpen(true) }}
          className="inline-flex min-h-[32px] shrink-0 items-center whitespace-nowrap rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink min-[960px]:hidden"
        >
          {RESULTS_STRINGS.toolbar.filters} ({chips.length})
        </button>
      </div>
      <FilterChips
        chips={chips.map((chip) => ({ ...chip, remove: () => { flow.change(withoutChip(params, chip.id), chip.id === "group" ? "group" : "filter") } }))}
        onClearAll={() => { flow.change(withoutAllChips(params), "filter") }}
      />
      <div className="mt-3 flex gap-6">
        <aside aria-label={RESULTS_STRINGS.facets.rail} className="hidden w-[248px] shrink-0 min-[960px]:block">
          {data ? <FacetRail seriesByDocument={seriesByDocument} facets={data.facets} params={params} onChange={applyFacet} /> : null}
        </aside>
        <ResultRegion state={state} controller={controller} params={params} flow={flow} inputRef={inputRef}
          initialEmptyLibrary={initialEmptyLibrary}
          onOpen={(itemId) => { write({ ...params, item: itemId }, "push") }} />
      </div>
      <Dialog open={sheetOpen} onClose={() => { setSheetOpen(false) }} title={RESULTS_STRINGS.facets.rail} testId="filter-sheet">
        {data ? (
          <FacetRail
            seriesByDocument={seriesByDocument}
            facets={data.facets}
            params={{ ...params, ...draft }}
            onChange={(patch) => { setDraft((prev) => ({ ...prev, ...patch })) }}
          />
        ) : null}
        <button
          ref={doneButton}
          type="button"
          onClick={() => {
            setSheetOpen(false)
            if (Object.keys(draft).length > 0) applyFacet(draft)
          }}
          className="mt-2 inline-flex min-h-[32px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent"
        >
          {RESULTS_STRINGS.toolbar.done}
        </button>
      </Dialog>
    </div>
  )
}
