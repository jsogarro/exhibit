import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { ChatExhibitCard } from "../../../../ui/chat/ChatExhibitCard"
import type { ExhibitCard } from "../../../../ui/chat/types"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"

const SAMPLE_CARD: ExhibitCard = {
  itemId: "itm_chart_1",
  itemVersionId: "itv_chart_1",
  documentId: "doc_01",
  documentVersionId: "dv_01",
  kind: "chart",
  title: "Core Inflation Trend",
  caption: "Quarterly YoY %",
  documentTitle: "Inflation Report 2025",
  publisher: "Central Bank",
  editionLabel: "Q4 2025",
  editionPeriod: "2025-12",
  pageNo: 4,
  bbox: { x: 0.1, y: 0.2, w: 0.8, h: 0.4 },
  contentRevision: "rev-1",
  cropSha256: null,
  cropUrl: "/v1/items/itm_chart_1/crop?version=itv_chart_1",
  copyPngUrl: "/v1/items/itm_chart_1/export?format=png&view=crop&version=itv_chart_1",
  citationUrl: "/v1/items/itm_chart_1/citation?version=itv_chart_1",
  sourceUrl: "/v1/items/itm_chart_1/source?version=itv_chart_1",
  pageUrl: "/v1/documents/doc_01/versions/dv_01/pages/4",
  pdfUrl: "/v1/documents/doc_01/versions/dv_01/pdf#page=4",
  citationText: "Inflation Report 2025, p. 4",
  actions: { canOpenSource: true, canCopyImage: true, canDownloadCrop: true, canOpenPdf: true },
}

describe("C5 heading hierarchy", () => {
  it("renders exhibit card title as h2 beneath the page h1 without skipping heading levels", () => {
    const { container } = render(
      <DialogStackProvider>
        <ToastProvider>
          <main>
            <h1 id="chat-heading">Chat</h1>
            <ChatExhibitCard card={SAMPLE_CARD} onOpenLightbox={vi.fn()} />
          </main>
        </ToastProvider>
      </DialogStackProvider>,
    )

    const headings = Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"))
    const levels = headings.map((el) => Number(el.tagName.slice(1)))

    expect(levels).toEqual([1, 2])
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i] - levels[i - 1]).toBeLessThanOrEqual(1)
    }
    expect(screen.getByRole("heading", { level: 2, name: SAMPLE_CARD.title })).toBeTruthy()
  })
})
