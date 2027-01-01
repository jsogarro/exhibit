"use client"

import { useState } from "react"

import { apiClient, type ApiClient } from "../api/client"
import { CropImage } from "../crop/CropImage"
import { writeImage } from "../lightbox/copy"
import { useToast } from "../primitives/Toast"
import { CHAT_STRINGS } from "../strings/chat"
import type { ExhibitCard } from "./types"

export interface ChatExhibitCardProps {
  readonly card: ExhibitCard
  readonly client?: ApiClient
  readonly onOpenLightbox: (card: ExhibitCard, view: "crop" | "page", trigger: HTMLElement | null) => void
}

async function copyExhibitImage(card: ExhibitCard, client: ApiClient, show: (message: string) => void): Promise<void> {
  const citationPromise = client
    .requestJson<{ readonly text: string }>(card.citationUrl)
    .then((res) => res.data.text)
    .catch(() => card.citationText)
  try {
    const pngPromise = client.requestRaw(card.copyPngUrl).then((res) => res.blob())
    await writeImage({ png: pngPromise, citation: citationPromise, title: card.title }, (items) =>
      navigator.clipboard.write(items),
    )
    show(`${CHAT_STRINGS.exhibit.copiedPrefix}${await citationPromise}`)
  } catch {
    const link = document.createElement("a")
    link.download = ""
    link.href = card.copyPngUrl
    link.click()
    const cit = await citationPromise.catch(() => card.citationText)
    show(cit ? `${CHAT_STRINGS.exhibit.copyFallback} ${cit}` : CHAT_STRINGS.exhibit.copyFallback)
  }
}

function ExhibitActionRow(props: {
  readonly card: ExhibitCard
  readonly trashed: boolean
  readonly copying: boolean
  readonly onCopy: () => void
  readonly onOpenLightbox: (card: ExhibitCard, view: "crop" | "page", trigger: HTMLElement | null) => void
}) {
  const { card, trashed, copying, onCopy, onOpenLightbox } = props
  const btnCls =
    "chat-pressable inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-canvas-sunk disabled:cursor-not-allowed disabled:opacity-50"
  return (
    <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-hairline bg-surface-2 px-3 py-2">
      <button
        type="button"
        disabled={trashed || !card.actions.canOpenSource}
        onClick={(e) => { onOpenLightbox(card, "crop", e.currentTarget) }}
        className={btnCls}
      >
        {CHAT_STRINGS.exhibit.inspect}
      </button>
      <button
        type="button"
        disabled={trashed || !card.actions.canOpenSource}
        onClick={(e) => { onOpenLightbox(card, "page", e.currentTarget) }}
        className={btnCls}
      >
        {CHAT_STRINGS.exhibit.onPage}
      </button>
      <button
        type="button"
        disabled={trashed || !card.actions.canCopyImage || copying}
        onClick={onCopy}
        className={btnCls}
      >
        {CHAT_STRINGS.exhibit.copyImage}
      </button>
      {!trashed && card.actions.canOpenPdf ? (
        <a
          href={card.pdfUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="chat-pressable inline-flex min-h-[34px] items-center rounded bg-accent px-2.5 text-xs font-medium text-on-accent hover:bg-accent-hover"
        >
          {CHAT_STRINGS.exhibit.openPdf(card.pageNo)}
        </a>
      ) : null}
    </div>
  )
}

export function ChatExhibitCard({ card, client = apiClient, onOpenLightbox }: ChatExhibitCardProps) {
  const toast = useToast()
  const [copying, setCopying] = useState(false)
  const kindLabel = card.kind === "table" ? CHAT_STRINGS.exhibit.table : CHAT_STRINGS.exhibit.chart
  const trashed = Boolean(card.inTrash)

  const handleCopy = (): void => {
    if (copying || trashed || !card.actions.canCopyImage) return
    setCopying(true)
    void copyExhibitImage(card, client, toast.show).finally(() => { setCopying(false) })
  }

  return (
    <article
      data-testid="chat-exhibit-card"
      data-item-id={card.itemId}
      data-item-version-id={card.itemVersionId}
      className="flex flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-sh-1"
    >
      <div className="p-3">
        {trashed ? (
          <div className="flex aspect-[4/3] w-full items-center justify-center rounded-sm border border-hairline bg-canvas-sunk text-sm text-muted">
            {CHAT_STRINGS.exhibit.inTrash}
          </div>
        ) : (
          <button
            type="button"
            disabled={!card.actions.canOpenSource}
            aria-label={`${CHAT_STRINGS.exhibit.inspect}: ${card.title}`}
            onClick={(e) => { onOpenLightbox(card, "crop", e.currentTarget) }}
            className="block w-full cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left disabled:cursor-not-allowed"
          >
            <CropImage
              itemId={card.itemId}
              src={card.cropUrl}
              alt={card.title}
              sizes="(max-width: 768px) 100vw, 420px"
              className="chat-crop-frame"
            />
          </button>
        )}

        <div className="mt-3 flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-pill bg-surface-2 px-2 py-0.5 text-xs font-medium text-ink-2">
              {kindLabel}
            </span>
            <span className="text-xs tabular-nums text-muted">
              {card.documentTitle}
              {card.editionLabel ? ` · ${card.editionLabel}` : ""} · p. {String(card.pageNo)}
            </span>
          </div>
          <h2 className="m-0 text-sm font-semibold text-ink">{card.title}</h2>
          {card.caption ? <p className="m-0 text-xs text-muted">{card.caption}</p> : null}
          <p className="m-0 text-xs text-ink-2">{card.citationText}</p>
        </div>
      </div>

      <ExhibitActionRow
        card={card}
        trashed={trashed}
        copying={copying}
        onCopy={handleCopy}
        onOpenLightbox={onOpenLightbox}
      />
    </article>
  )
}
