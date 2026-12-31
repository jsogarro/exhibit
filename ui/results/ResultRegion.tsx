"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { RESULTS_STRINGS } from "../strings/results"
import type { UrlParams } from "../url/params"
import { hasFilters, withoutAllChips } from "./chips"
import { ResultGrid } from "./ResultGrid"
import { EmptyState, ResultStatus, Skeletons } from "./ResultStatus"
import type { SearchController, SearchState } from "./search-controller"
import { Toolbar } from "./Toolbar"
import type { useResultsFlow } from "./use-results-flow"

function useHeldHeight(ref: React.RefObject<HTMLDivElement | null>, state: SearchState): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (state.source === "keyword") {
      const grid = el.querySelector("table")
      if (!grid) return
      const measure = () => {
        el.style.setProperty("--held-height", String(grid.getBoundingClientRect().height) + "px")
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(grid)
      return () => { observer.disconnect() }
    } else if (state.source !== "hybrid") {
      el.style.removeProperty("--held-height")
    } else if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.animate([{ opacity: 0.9 }, { opacity: 1 }], { duration: 120 })
    }
  }, [ref, state.source, state.resultVersion])
}

function Paging({ state, controller }: { readonly state: SearchState; readonly controller: SearchController }) {
  const data = state.data
  const moreButton = useRef<HTMLButtonElement | null>(null)
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastScrollY = useRef<number | null>(null)
  useEffect(() => {
    if (!data?.nextCursor) return
    const onScroll = () => {
      if (lastScrollY.current === window.scrollY) return
      lastScrollY.current = window.scrollY
      clearTimeout(scrollTimer.current)
      scrollTimer.current = setTimeout(() => {
        const rect = moreButton.current?.getBoundingClientRect()
        if (rect && rect.top >= 0 && rect.bottom <= window.innerHeight) controller.more()
      }, 150)
    }
    window.addEventListener("scroll", onScroll, { passive: true })
    return () => { clearTimeout(scrollTimer.current); window.removeEventListener("scroll", onScroll) }
  }, [controller, data?.nextCursor])

  return (
    <>
      {data?.meta.depthLimited ? <p className="mt-3 text-sm text-muted">{RESULTS_STRINGS.depthLimited}</p> : null}
      {data?.nextCursor ? (
        <div className="mt-4 flex justify-center">
          <button
            type="button"
            ref={moreButton}
            disabled={state.moreLoading}
            onClick={() => {
              // The browser may still owe a scroll event for positioning this button.
              lastScrollY.current = window.scrollY
              clearTimeout(scrollTimer.current)
              controller.more()
            }}
            className="inline-flex min-h-[32px] items-center rounded border border-control-border bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-2 disabled:opacity-60"
          >
            {RESULTS_STRINGS.showMore}
          </button>
        </div>
      ) : null}
    </>
  )
}

function resolveRegionBody(
  state: SearchState,
  params: UrlParams,
  initialEmptyLibrary: boolean,
): "skeleton" | "hits" | "empty" | "none" {
  const data = state.data
  if (data === null) {
    const showInitialEmpty = initialEmptyLibrary && !params.q && !hasFilters(params) && !state.problem
    return showInitialEmpty ? "empty" : "skeleton"
  }
  if (data.hits.length > 0) return "hits"
  return state.hybridPending || state.problem ? "none" : "empty"
}

export function ResultRegion({ params, controller, state, flow, inputRef, onOpen, initialEmptyLibrary = false }: {
  readonly params: UrlParams
  readonly controller: SearchController
  readonly state: SearchState
  readonly flow: ReturnType<typeof useResultsFlow>
  readonly inputRef: React.RefObject<HTMLInputElement | null>
  readonly onOpen: (itemId: string) => void
  readonly initialEmptyLibrary?: boolean
}) {
  const gridWrap = useRef<HTMLDivElement | null>(null)
  useHeldHeight(gridWrap, state)
  const data = state.data
  const hits = data?.hits ?? []
  const view = params.view ?? "grid"
  const body = resolveRegionBody(state, params, initialEmptyLibrary)
  return (
    <section
      aria-label={RESULTS_STRINGS.region}
      aria-busy={state.phase === "loading"}
      className="min-w-0 flex-1"
      onFocus={() => { controller.setSwapHeld(true) }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) controller.setSwapHeld(false)
      }}
    >
      <Toolbar
        facets={data?.facets ?? null}
        total={data?.meta.total?.value}
        view={view}
        grouped={params.group === "report"}
        onView={(next) => { flow.change({ ...params, view: next === "grid" ? undefined : next }, "view") }}
        onToggleGroup={() => { flow.change({ ...params, group: params.group === "report" ? undefined : "report" }, "group") }}
      />
      <ResultStatus state={state} controller={controller} />
      <div ref={gridWrap} id={hits.length ? undefined : "results-grid"} tabIndex={hits.length ? undefined : -1}
        className={`min-h-[var(--held-height,0px)] ${state.problem ? "[&_img]:opacity-60" : ""}`}>
        {body === "skeleton" ? <Skeletons /> : null}
        {body === "hits" && data !== null ? (
          <ResultGrid
            items={hits}
            groups={params.group === "report" ? data.groups : null}
            view={view}
            resultVersion={state.resultVersion}
            queryInputRef={inputRef}
            onOpen={onOpen}
            showKind={params.kind === undefined}
          />
        ) : null}
        {body === "empty" ? (
          <EmptyState
            params={params}
            onClearAll={() => { flow.change(withoutAllChips(params), "filter") }}
            onPickTitle={(title) => { flow.onEnterUrl(`/?q=${encodeURIComponent(title)}`) }}
          />
        ) : null}
      </div>
      <Paging state={state} controller={controller} />
    </section>
  )
}
