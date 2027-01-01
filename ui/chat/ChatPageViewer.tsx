"use client"

import { useEffect, useState, type CSSProperties } from "react"

import { apiClient, type ApiClient } from "../api/client"
import { Dialog } from "../primitives/Dialog"
import { CHAT_STRINGS } from "../strings/chat"
import { getDocumentVersionPage } from "./api"
import { spanQuoteIdentityKey } from "./ChatCitations"
import type { DocumentVersionPage, ReleasedSpanRef, SpanHighlight } from "./types"

export interface ChatPageViewerProps {
  readonly span: ReleasedSpanRef | null
  readonly client?: ApiClient
  readonly onClose: () => void
}

const pct = (value: number): string => `${String(Math.max(0, Math.min(1, value)) * 100)}%`

function HighlightBoxes({ highlight }: { readonly highlight: SpanHighlight | null }) {
  if (highlight?.status !== "mapped" || highlight.boxes.length === 0) return null
  return (
    <>
      {highlight.boxes.map((box, idx) => (
        <span
          key={`${String(idx)}-${String(box.x)}-${String(box.y)}`}
          aria-hidden="true"
          data-testid="chat-highlight-box"
          className="chat-highlight-box"
          style={
            {
              "--x": pct(box.x),
              "--y": pct(box.y),
              "--w": pct(box.w),
              "--h": pct(box.h),
            } as CSSProperties
          }
        />
      ))}
    </>
  )
}

function PageViewerContent({
  span,
  page,
  failed,
}: {
  readonly span: ReleasedSpanRef
  readonly page: DocumentVersionPage | null
  readonly failed: boolean
}) {
  if (failed) {
    return (
      <p role="alert" className="m-0 rounded border border-bad bg-bad-soft px-3 py-2 text-sm text-bad">
        {CHAT_STRINGS.pageViewer.unavailable}
      </p>
    )
  }
  if (!page) {
    return (
      <p role="status" className="m-0 text-sm text-muted">
        {CHAT_STRINGS.pageViewer.loading}
      </p>
    )
  }

  const effectiveHighlight = page.highlight ?? span.highlight ?? null
  const isMapped = effectiveHighlight?.status === "mapped" && effectiveHighlight.boxes.length > 0
  const quoteText = page.snippet ?? span.quote

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-ink-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-ink">{page.documentTitle}</span>
          {page.editionLabel ? <span className="text-muted">· {page.editionLabel}</span> : null}
          <span className="tabular-nums text-muted">
            · {CHAT_STRINGS.pageViewer.pageOf(page.pageNo, page.pageCount)}
          </span>
        </div>
        <a
          href={page.pdfUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="chat-pressable inline-flex min-h-[34px] items-center rounded bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent-hover"
        >
          {CHAT_STRINGS.pageViewer.openPdf(page.pageNo)}
        </a>
      </div>

      {quoteText ? (
        <blockquote className="m-0 rounded-lg border-l-4 border-accent bg-surface-2 px-4 py-3 text-sm text-ink">
          <p className="m-0 text-xs font-medium uppercase tracking-wide text-muted">
            {CHAT_STRINGS.pageViewer.quoteLabel}
          </p>
          <p className="m-0 mt-1 text-sm text-ink">&ldquo;{quoteText}&rdquo;</p>
          {isMapped ? null : (
            <p className="m-0 mt-1.5 text-xs text-muted">{CHAT_STRINGS.pageViewer.quoteOnlyNote}</p>
          )}
        </blockquote>
      ) : null}

      {page.pageImageUrl ? (
        <div className="flex justify-center rounded-lg bg-canvas-sunk p-2">
          <div className="relative max-w-full overflow-hidden">
            <img
              data-testid="chat-page-image"
              src={page.pageImageUrl}
              alt={`${page.documentTitle}, page ${String(page.pageNo)}`}
              className="block max-h-[58vh] max-w-full object-contain"
            />
            <HighlightBoxes highlight={effectiveHighlight} />
          </div>
        </div>
      ) : (
        <p className="m-0 rounded border border-hairline bg-surface-2 px-3 py-2 text-sm text-muted">
          {CHAT_STRINGS.pageViewer.noImage}
        </p>
      )}
    </div>
  )
}

export function ChatPageViewer({ span, client = apiClient, onClose }: ChatPageViewerProps) {
  const [state, setState] = useState<{
    readonly key: string
    readonly page: DocumentVersionPage | null
    readonly failed: boolean
  } | null>(null)

  const key = span ? spanQuoteIdentityKey(span) : ""

  useEffect(() => {
    if (!span) return
    const controller = new AbortController()
    void getDocumentVersionPage(
      {
        documentId: span.documentId,
        documentVersionId: span.documentVersionId,
        pageNo: span.pageNo,
        spanId: span.spanId,
        normStart: span.normStart,
        normEnd: span.normEnd,
        textSha256: span.textSha256,
      },
      client,
      controller.signal,
    ).then(
      (page) => {
        if (!controller.signal.aborted) setState({ key, page, failed: false })
      },
      () => {
        if (!controller.signal.aborted) setState({ key, page: null, failed: true })
      },
    )
    return () => {
      controller.abort()
    }
  }, [span, client, key])

  if (!span) return null
  const current = state?.key === key ? state : null

  return (
    <Dialog
      open
      onClose={onClose}
      title={`${span.documentTitle} · p. ${String(span.pageNo)}`}
      className="chat-page-dialog"
      testId="chat-page-viewer"
    >
      <PageViewerContent
        span={span}
        page={current?.page ?? null}
        failed={current?.failed ?? false}
      />
    </Dialog>
  )
}
