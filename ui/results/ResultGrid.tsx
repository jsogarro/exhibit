"use client"

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react"

import { useSlots } from "../shell/slot-types"
import { RESULTS_STRINGS } from "../strings/results"
import type { ResultGroup, ResultHit } from "./api"
import { registerGrid } from "./focus"
import { moveGridFocus, moveStripFocus } from "./grid-keys"
import { ReportStrip } from "./ReportStrip"
import { ResultCard } from "./ResultCard"
import { ResultRow } from "./ResultRow"

export interface ResultGridProps {
  readonly items: readonly ResultHit[]
  readonly groups?: readonly ResultGroup[] | null
  readonly view: "grid" | "list"
  readonly resultVersion: number
  readonly queryInputRef: RefObject<HTMLInputElement | null>
  readonly onOpen: (itemId: string) => void
  readonly showKind?: boolean
  readonly highlightId?: string | null
}

const COLUMN_CLASS = ["", "grid-cols-1", "grid-cols-2", "grid-cols-3", "grid-cols-4"] as const

function columnsForWidth(width: number): number {
  if (window.innerWidth <= 320) return 1
  if (width >= 960) return 4
  if (width >= 640) return 3
  return 2
}

// The row wrappers are computed from the measured width, so the 2-D key model and the DOM agree.
function useColumns(ref: RefObject<HTMLElement | null>): number {
  const [columns, setColumns] = useState(4)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === "undefined") return
    const apply = (): void => {
      setColumns(columnsForWidth(el.clientWidth))
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [ref])
  return columns
}

function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

function isGridKeyChord(event: KeyboardEvent): boolean {
  if (event.metaKey || event.altKey) return false
  return !event.ctrlKey || event.key === "Home" || event.key === "End"
}

type CellMap = RefObject<Map<number, HTMLTableCellElement>>

function useGridFocus(props: ResultGridProps, flat: readonly ResultHit[], cellRefs: CellMap) {
  const { resultVersion } = props
  const [tabStop, setTabStop] = useState(0)

  const moveTabStop = useCallback((index: number) => {
    setTabStop(index)
  }, [])

  const [seenVersion, setSeenVersion] = useState(resultVersion)
  if (seenVersion !== resultVersion) {
    setSeenVersion(resultVersion)
    setTabStop(0)
  }

  useEffect(
    () =>
      registerGrid({
        focusTabStop: () => {
          const el = cellRefs.current.get(tabStop)
          el?.focus()
          return el !== undefined
        },
        focusCard: (itemId) => {
          const index = flat.findIndex((h) => h.itemId === itemId)
          const el = cellRefs.current.get(index)
          if (!el) return false
          moveTabStop(index)
          el.focus()
          return true
        },
      }),
    [flat, moveTabStop, tabStop, cellRefs],
  )


  return { tabStop, moveTabStop }
}

function useCardKeys(props: ResultGridProps, flat: readonly ResultHit[], navigation: {
  readonly cellRefs: CellMap
  readonly moveTabStop: (index: number) => void
  readonly columns: number
}) {
  const { groups, view, queryInputRef, onOpen } = props
  const { cellRefs, moveTabStop, columns } = navigation
  const { collect } = useSlots()
  return (index: number) => (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    const hit = flat.at(index)
    if (!hit) return
    if (event.key === "Escape") {
      event.preventDefault()
      queryInputRef.current?.focus()
      return
    }
    if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      collect?.toggle(hit.itemId)
      return
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      onOpen(hit.itemId)
      return
    }
    if (!isGridKeyChord(event)) return
    const next = groups
      ? moveStripFocus({ index, rowLengths: groups.map((g) => g.hits.length), key: event.key, ctrlKey: event.ctrlKey })
      : moveGridFocus({ index, count: flat.length, columns, view, key: event.key, ctrlKey: event.ctrlKey })
    if (next === null) return
    event.preventDefault()
    moveTabStop(next)
    cellRefs.current.get(next)?.focus()
  }


}

export function ResultGrid(props: ResultGridProps) {
  const { items, groups, view, onOpen, showKind = false, highlightId } = props
  const hintId = useId()
  const containerRef = useRef<HTMLTableElement | null>(null)
  const cellRefs = useRef(new Map<number, HTMLTableCellElement>())
  const measured = useColumns(containerRef)
  const columns = view === "list" ? 1 : measured
  const flat = groups ? groups.flatMap((g) => g.hits) : items
  const { tabStop, moveTabStop } = useGridFocus(props, flat, cellRefs)
  const onKeyDown = useCardKeys(props, flat, { cellRefs, moveTabStop, columns })
  const renderCard = (hit: ResultHit, index: number) => {
    const Card = view === "list" && !groups ? ResultRow : ResultCard
    return (
      <Card
        key={hit.itemId}
        hit={hit}
        variant="card"
        tabStop={index === tabStop}
        showKind={showKind}
        highlight={highlightId === hit.itemId}
        hintId={hintId}
        cellRef={(el: HTMLTableCellElement | null) => {
          if (el) cellRefs.current.set(index, el)
          else cellRefs.current.delete(index)
        }}
        onOpen={onOpen}
        onKeyDown={onKeyDown(index)}
        onFocusCard={() => {
          moveTabStop(index)
        }}
      />
    )
  }


  let cursor = 0
  const nextCard = (hit: ResultHit) => renderCard(hit, cursor++)
  return (
    <>
      <span id={hintId} className="sr-only">{RESULTS_STRINGS.cardHint}</span>
      {/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: The keyboard-operated grid uses a native table for its row structure. */}
      <table ref={containerRef} id="results-grid" role="grid" tabIndex={-1} aria-label={RESULTS_STRINGS.grid}
        data-columns={groups ? undefined : columns}
        onFocus={(event) => {
          if (event.target === event.currentTarget) cellRefs.current.get(tabStop)?.focus()
        }}
        className="block w-full focus:outline-none">
        {groups ? groups.map((group) => (
          <ReportStrip key={group.documentId} group={group}>{group.hits.map(nextCard)}</ReportStrip>
        )) : (
          <tbody className="block">
            {chunk(flat, columns).map((row, rowIndex) => (
              <tr key={row[0].itemId} data-row={rowIndex} className={`mb-3 grid gap-3 ${COLUMN_CLASS[columns]}`}>
                {row.map(nextCard)}
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </>
  )
}
