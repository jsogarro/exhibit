import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { Item } from "../../../../ui/lightbox/api"
import { ZoomStage } from "../../../../ui/lightbox/ZoomStage"

class FakeResizeObserver {
  observe(): void { /* noop */ }
  disconnect(): void { /* noop */ }
  unobserve(): void { /* noop */ }
}

describe("ZoomStage historical retired item preview (F7)", () => {
  it("uses the versioned PNG export route for a retired historical item with supersededBy=null", () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
    const retiredItem: Item = {
      itemId: "itm_01RETIRED0000000000000001",
      itemVersionId: "itv_01RETIRED0000000000000001",
      documentId: "doc_01RETIRED0000000000000001",
      documentVersionId: "dv_01RETIRED0000000000000001",
      documentTitle: "Archive Report",
      publisherName: null,
      seriesName: null,
      editionLabel: null,
      editionPeriod: null,
      pageNo: 1,
      ordinal: 0,
      kind: "chart",
      title: "Retired Historical Chart",
      titlePrinted: true,
      summary: "Removed in v2",
      status: "superseded",
      cropSha256: "a".repeat(64),
      pageImageSha256: "b".repeat(64),
      supersededBy: null,
    }

    const { container } = render(<ZoomStage item={retiredItem} percent={100} zoom={vi.fn()} />)
    const img = container.querySelector("img")
    expect(img?.getAttribute("src")).toBe(
      "/v1/items/itm_01RETIRED0000000000000001/export?format=png&view=crop&version=itv_01RETIRED0000000000000001",
    )
  })
})
