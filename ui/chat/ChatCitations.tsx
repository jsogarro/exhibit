"use client"

import type { ChatItemRef, ChatSentence, ReleasedSpanRef } from "./types"

export type NumberedCitation =
  | {
      readonly index: number
      readonly key: string
      readonly kind: "span"
      readonly label: string
      readonly span: ReleasedSpanRef
    }
  | {
      readonly index: number
      readonly key: string
      readonly kind: "item"
      readonly label: string
      readonly itemRef: ChatItemRef
    }

export interface TurnCitationIndex {
  readonly all: readonly NumberedCitation[]
  readonly bySentence: ReadonlyMap<string, readonly NumberedCitation[]>
}

export function spanQuoteIdentityKey(span: ReleasedSpanRef): string {
  return [
    "span",
    span.documentId,
    span.documentVersionId,
    String(span.pageNo),
    span.spanId,
    span.textSha256,
    String(span.normStart),
    String(span.normEnd),
  ].join(":")
}

function itemCitationKey(ref: ChatItemRef): string {
  return `item:${ref.itemVersionId}:${ref.cellId ?? ref.observationId ?? "item"}`
}

function appendUniqueCitation(list: NumberedCitation[], seen: Set<string>, cit: NumberedCitation): void {
  if (seen.has(cit.key)) return
  seen.add(cit.key)
  list.push(cit)
}

type CitationInput =
  | {
      readonly key: string
      readonly kind: "span"
      readonly label: string
      readonly span: ReleasedSpanRef
    }
  | {
      readonly key: string
      readonly kind: "item"
      readonly label: string
      readonly itemRef: ChatItemRef
    }

export function collectTurnCitations(sentences: readonly ChatSentence[]): TurnCitationIndex {
  const byKey = new Map<string, NumberedCitation>()
  const all: NumberedCitation[] = []
  const bySentence = new Map<string, NumberedCitation[]>()

  const register = (entry: CitationInput): NumberedCitation => {
    const existing = byKey.get(entry.key)
    if (existing) return existing
    const created: NumberedCitation =
      entry.kind === "span"
        ? { index: all.length + 1, key: entry.key, kind: "span", label: entry.label, span: entry.span }
        : { index: all.length + 1, key: entry.key, kind: "item", label: entry.label, itemRef: entry.itemRef }
    byKey.set(entry.key, created)
    all.push(created)
    return created
  }

  for (const sentence of sentences) {
    const list: NumberedCitation[] = []
    const seen = new Set<string>()
    for (const span of sentence.spanRefs ?? []) {
      const cit = register({
        key: spanQuoteIdentityKey(span),
        kind: "span",
        label: `${span.documentTitle}, p. ${String(span.pageNo)}`,
        span,
      })
      appendUniqueCitation(list, seen, cit)
    }
    for (const ref of sentence.refs) {
      const cit = register({
        key: itemCitationKey(ref),
        kind: "item",
        label: `Figure source (${ref.itemVersionId})`,
        itemRef: ref,
      })
      appendUniqueCitation(list, seen, cit)
    }
    bySentence.set(sentence.id, list)
  }

  return { all, bySentence }
}

export interface CitationChipButtonProps {
  readonly citation: NumberedCitation
  readonly onOpenSpan: (span: ReleasedSpanRef, trigger: HTMLElement | null) => void
  readonly onOpenItem: (ref: ChatItemRef, trigger: HTMLElement | null) => void
}

export function CitationChipButton({ citation, onOpenSpan, onOpenItem }: CitationChipButtonProps) {
  return (
    <button
      type="button"
      data-testid="chat-citation-chip"
      data-citation-index={String(citation.index)}
      aria-label={`Citation ${String(citation.index)}: ${citation.label}`}
      onClick={(e) => {
        if (citation.kind === "span") onOpenSpan(citation.span, e.currentTarget)
        else onOpenItem(citation.itemRef, e.currentTarget)
      }}
      className="chat-pressable ml-1 inline-flex min-h-[24px] min-w-[24px] items-center justify-center rounded-pill border border-accent bg-accent-soft px-2 py-0.5 text-xs font-semibold tabular-nums text-accent-ink hover:bg-accent hover:text-on-accent"
    >
      [{citation.index}]
    </button>
  )
}

export function CitationLegend(props: {
  readonly citations: readonly NumberedCitation[]
  readonly onOpenSpan: (span: ReleasedSpanRef, trigger: HTMLElement | null) => void
  readonly onOpenItem: (ref: ChatItemRef, trigger: HTMLElement | null) => void
}) {
  if (props.citations.length === 0) return null
  return (
    <div className="border-t border-hairline pt-2.5">
      <p className="m-0 mb-1.5 text-xs font-semibold text-muted">Citations</p>
      <ol className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {props.citations.map((cit) => (
          <li key={cit.key}>
            <button
              type="button"
              onClick={(e) => {
                if (cit.kind === "span") props.onOpenSpan(cit.span, e.currentTarget)
                else props.onOpenItem(cit.itemRef, e.currentTarget)
              }}
              className="chat-pressable inline-flex min-h-[28px] items-center gap-1 rounded border border-hairline-strong bg-surface-2 px-2 py-0.5 text-xs text-ink-2 hover:border-accent hover:text-ink"
            >
              <span className="font-semibold tabular-nums text-accent-ink">[{cit.index}]</span>
              <span>{cit.label}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  )
}
