import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createApiClient } from "../../../../ui/api/client"
import { CropImage } from "../../../../ui/crop/CropImage"
import type { DocumentSummary } from "../../../../ui/documents/api"
import { LibraryPageClient } from "../../../../ui/library/LibraryPageClient"
import { LightboxHost } from "../../../../ui/lightbox/LightboxHost"
import { rememberOpener, restoreOpener } from "../../../../ui/lightbox/opener"
import { DialogStackProvider } from "../../../../ui/primitives/Dialog"
import { ToastProvider } from "../../../../ui/primitives/Toast"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

const PUBLISHED_A: DocumentSummary = {
  id: "doc_01C5LIBA0000000000000001",
  sourceId: "src_01C500000000000000000001",
  locator: "reports/inflation-2025.pdf",
  title: "Inflation Report 2025",
  publisherId: "pub_01",
  publisherName: "Central Bank",
  seriesId: "pser_01",
  seriesName: "Inflation Report",
  editionId: "edn_01",
  editionLabel: "Q4 2025",
  editionPeriod: "2025-12",
  publishedVersionId: "dv_01C5VERA0000000000000001",
  itemCount: 3,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-20T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const PUBLISHED_B: DocumentSummary = {
  id: "doc_01C5LIBB0000000000000002",
  sourceId: "src_01C500000000000000000001",
  locator: "reports/growth-2025.pdf",
  title: "Growth Outlook 2025",
  publisherId: "pub_01",
  publisherName: "Central Bank",
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: "2025",
  editionPeriod: "2025-11",
  publishedVersionId: "dv_01C5VERB0000000000000002",
  itemCount: 2,
  displayState: "ready",
  estimate: null,
  createdAt: "2026-12-21T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

const UNPUBLISHED: DocumentSummary = {
  id: "doc_01C5LIBC0000000000000003",
  sourceId: "src_01C500000000000000000001",
  locator: "reports/draft.pdf",
  title: "Draft Report",
  publisherId: null,
  publisherName: null,
  seriesId: null,
  seriesName: null,
  editionId: null,
  editionLabel: null,
  editionPeriod: null,
  publishedVersionId: null,
  itemCount: 0,
  displayState: "awaiting_start",
  estimate: null,
  createdAt: "2026-12-22T00:00:00.000Z",
  deletedAt: null,
  purgeAt: null,
}

class FakeResizeObserver {
  observe(): void { /* noop */ }
  disconnect(): void { /* noop */ }
  unobserve(): void { /* noop */ }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState(null, "", "/")
})

describe("C5 Slice 1: LightboxHost version cleanup, opener scroll restoration, Library chat selection & versioned CropImage", () => {
  it("clears version on direct-URL closeItem while preserving thread selection", async () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)
    window.history.replaceState(
      { lightboxOpenedBy: "url" },
      "",
      "/chat?thread=cnv_01TEST&item=itm_01TEST&version=itv_01PINNED&v=crop",
    )
    const itemPayload = {
      itemId: "itm_01TEST",
      itemVersionId: "itv_01PINNED",
      documentId: "doc_01",
      documentVersionId: "dv_01",
      documentTitle: "Inflation Report 2025",
      publisherName: null,
      seriesName: null,
      editionLabel: null,
      editionPeriod: null,
      pageNo: 2,
      ordinal: 0,
      kind: "chart",
      title: "Core Inflation Trend",
      titlePrinted: true,
      summary: "Inflation chart",
      status: "live",
      cropSha256: null,
      pageImageSha256: null,
      supersededBy: null,
    }
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = requestUrl(input)
      if (url.includes("/v1/search")) return Promise.resolve(jsonResponse({ data: [] }))
      if (url.includes("/data")) return Promise.resolve(jsonResponse({ table: null, series: [] }))
      return Promise.resolve(jsonResponse(itemPayload))
    })

    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <DialogStackProvider>
          <ToastProvider>
            <LightboxHost />
          </ToastProvider>
        </DialogStackProvider>
      </SlotsContext.Provider>,
    )

    const closeBtn = await screen.findByRole("button", { name: "Close" })
    fireEvent.click(closeBtn)

    await waitFor(() => {
      const params = new URLSearchParams(window.location.search)
      expect(params.get("thread")).toBe("cnv_01TEST")
      expect(params.get("item")).toBeNull()
      expect(params.get("version")).toBeNull()
      expect(params.get("v")).toBeNull()
    })
  })

  it("restores focus to exact opener chip and restores window and container scroll positions", () => {
    const container = document.createElement("div")
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 1200 })
    Object.defineProperty(container, "clientHeight", { configurable: true, value: 400 })
    container.scrollTop = 340

    const chip = document.createElement("button")
    chip.textContent = "[1]"
    container.append(chip)
    document.body.append(container)

    const scrollToSpy = vi.spyOn(window, "scrollTo").mockImplementation(vi.fn())
    Object.defineProperty(window, "scrollX", { configurable: true, value: 0 })
    Object.defineProperty(window, "scrollY", { configurable: true, value: 480 })

    rememberOpener(chip)

    Object.defineProperty(window, "scrollY", { configurable: true, value: 0 })
    container.scrollTop = 0

    restoreOpener(() => false)

    expect(document.activeElement).toBe(chip)
    expect(scrollToSpy).toHaveBeenCalledWith(0, 480)
    expect(container.scrollTop).toBe(340)

    container.remove()
  })

  it("allows explicit multi-PDF selection from Library into /chat?docs=... and skips unpublished documents", async () => {
    const client = createApiClient({
      fetchImpl: (input) => {
        const url = requestUrl(input)
        if (url === "/v1/library") return Promise.resolve(jsonResponse({ data: [PUBLISHED_A, PUBLISHED_B, UNPUBLISHED] }))
        if (url === "/v1/library?trash=true") return Promise.resolve(jsonResponse({ data: [] }))
        return Promise.resolve(jsonResponse({ data: [] }))
      },
    })

    render(
      <DialogStackProvider>
        <ToastProvider>
          <LibraryPageClient client={client} />
        </ToastProvider>
      </DialogStackProvider>,
    )

    await screen.findByText("Inflation Report 2025")

    const cbA = screen.getByRole("checkbox", { name: /Select Inflation Report 2025 for chat/i })
    const cbB = screen.getByRole("checkbox", { name: /Select Growth Outlook 2025 for chat/i })
    expect(screen.queryByRole("checkbox", { name: /Draft Report/i })).toBeNull()

    fireEvent.click(cbA)
    fireEvent.click(cbB)

    const chatLink = screen.getByRole("link", { name: /Chat with selected \(2\)/i })
    expect(chatLink.getAttribute("href")).toBe(
      `/chat?docs=${encodeURIComponent(`${PUBLISHED_A.id},${PUBLISHED_B.id}`)}`,
    )

    const rowA = screen.getAllByTestId("library-document-row").find((el) => el.textContent?.includes("Inflation Report 2025"))
    expect(rowA).toBeTruthy()
    if (rowA) {
      expect(within(rowA).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(
        `/chat?docs=${encodeURIComponent(PUBLISHED_A.id)}`,
      )
    }
  })

  it("CropImage renders explicit versioned src when provided and keeps responsive srcSet otherwise", () => {
    const { rerender, container } = render(
      <CropImage
        itemId="itm_01"
        src="/v1/items/itm_01/crop?version=itv_01"
        alt="Versioned chart"
        sizes="(max-width: 768px) 100vw, 480px"
      />,
    )
    const img = container.querySelector("img")
    expect(img?.getAttribute("src")).toBe("/v1/items/itm_01/crop?version=itv_01")
    expect(img?.getAttribute("srcset")).toBeNull()

    rerender(<CropImage itemId="itm_01" alt="Default chart" sizes="320px" />)
    const defaultImg = container.querySelector("img")
    expect(defaultImg?.getAttribute("src")).toBe("/v1/items/itm_01/crop?w=480")
    expect(defaultImg?.getAttribute("srcset")).toContain("w=320")
  })
})
