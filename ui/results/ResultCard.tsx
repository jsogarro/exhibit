"use client"

import { useId, type KeyboardEvent, type Ref } from "react"

import { CropImage } from "../crop/CropImage"
import { useSlots } from "../shell/slot-types"
import { RESULTS_STRINGS } from "../strings/results"
import type { ResultHit } from "./api"
import { cardAltText, cardCaption } from "./caption"

export interface ResultCardProps {
  readonly hit: ResultHit
  readonly variant: "card" | "row"
  readonly tabStop: boolean
  readonly showKind: boolean
  readonly highlight?: boolean
  readonly hintId: string
  readonly cellRef?: Ref<HTMLTableCellElement>
  readonly onOpen: (itemId: string) => void
  readonly onKeyDown: (event: KeyboardEvent<HTMLTableCellElement>) => void
  readonly onFocusCard: () => void
}

function CollectButton({ itemId, title }: { readonly itemId: string; readonly title: string }) {
  const { collect } = useSlots()
  if (!collect) return null
  const collected = collect.isCollected(itemId)
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={RESULTS_STRINGS.collect(title)}
      aria-pressed={collected}
      onClick={(event) => {
        event.stopPropagation()
        collect.toggle(itemId)
      }}
      className="absolute right-1.5 top-1.5 z-10 inline-flex h-7 min-h-[28px] w-7 min-w-[28px] items-center justify-center rounded-pill border border-control-border bg-surface text-ink shadow-sh-1 hover:bg-surface-2"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.75">
        {collected ? <path d="M3 8.5l3.2 3L13 4.5" /> : <path d="M8 3v10M3 8h10" />}
      </svg>
    </button>
  )
}

function KindGlyph({ kind }: { readonly kind: ResultHit["kind"] }) {
  return (
    <span
      aria-hidden="true"
      className="absolute bottom-1.5 left-1.5 z-10 inline-flex h-5 min-w-[20px] items-center justify-center rounded-sm bg-surface px-1 text-[11px] font-medium text-muted shadow-sh-1"
    >
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d={kind === "chart" ? "M2 2v12h12M4 10l3-4 3 2 4-5" : "M2 3h12v10H2zM2 7h12M7 3v10"} />
      </svg>
    </span>
  )
}

export function ResultCard({ hit, variant, tabStop, showKind, highlight, hintId, cellRef, onOpen, onKeyDown, onFocusCard }: ResultCardProps) {
  const slots = useSlots()
  const labelId = useId()
  const captionId = useId()
  const caption = cardCaption(hit)
  const frame = variant === "row" ? "w-[120px] shrink-0" : "w-full"
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: An ARIA grid uses focusable gridcells for two-dimensional keyboard navigation.
    <td role="gridcell"
      ref={cellRef}
      tabIndex={tabStop ? 0 : -1}
      aria-labelledby={`${labelId} ${captionId}`}
      aria-describedby={hintId}
      data-item-id={hit.itemId}
      data-testid="result-card"
      onClick={() => {
        onOpen(hit.itemId)
      }}
      onFocus={onFocusCard}
      onKeyDown={onKeyDown}
      className={`group relative flex min-w-0 cursor-pointer rounded border bg-surface p-2 shadow-sh-1 hover:bg-surface-2 ${
        highlight ? "border-accent" : "border-hairline"
      } ${variant === "row" ? "flex-row items-center gap-3" : "flex-col gap-2"}`}
    >
      <div className={`relative ${frame}`}>
        <CropImage itemId={hit.itemId} alt={cardAltText(hit)} className={variant === "row" ? "h-[68px]" : undefined} sizes={variant === "row" ? "120px" : "(min-width: 960px) 25vw, 50vw"} />
        {showKind ? <KindGlyph kind={hit.kind} /> : null}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p id={labelId} className="m-0 line-clamp-2 min-h-[2.5rem] text-sm font-medium leading-5 text-ink">
          {hit.title}{" "}
        </p>
        <p id={captionId} className="m-0 truncate text-xs tabular-nums text-muted">
          {caption}
        </p>
        {slots.cardBadges.map((badge) => (
          <span key={badge.id}>{badge.render(hit.itemId)}</span>
        ))}
      </div>
      <CollectButton itemId={hit.itemId} title={hit.title} />
    </td>
  )
}
