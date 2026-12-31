import { render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ActionBar } from "../../../../ui/lightbox/ActionBar"
import type { Item } from "../../../../ui/lightbox/api"
import { ResultCard } from "../../../../ui/results/ResultCard"
import type { ResultHit } from "../../../../ui/results/api"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

afterEach(() => {
  vi.unstubAllGlobals()
})

const TABLE_ITEM: Item = {
  itemId: "itm_tbl_1",
  itemVersionId: "itv_tbl_1",
  documentId: "doc_1",
  documentVersionId: "dv_1",
  documentTitle: "Financial Stability Report",
  publisherName: "Fed",
  seriesName: "FSR",
  editionLabel: "Nov 2025",
  editionPeriod: "2025-11-01",
  pageNo: 3,
  ordinal: 0,
  kind: "table",
  title: "Household debt arrears",
  titlePrinted: true,
  summary: "Table summary",
  status: "live",
  cropSha256: null,
  pageImageSha256: null,
  supersededBy: null,
}

const TABLE_HIT: ResultHit = {
  itemId: "itm_tbl_1",
  itemVersionId: "itv_tbl_1",
  documentId: "doc_1",
  documentVersionId: "dv_1",
  documentTitle: "Financial Stability Report",
  publisherName: "Fed",
  seriesName: "FSR",
  editionLabel: "Nov 2025",
  editionPeriod: "2025-11-01",
  pageNo: 3,
  kind: "table",
  title: "Household debt arrears",
  caption: null,
  summary: "Table summary",
}

describe("MVP hidden structured exports and unavailable features", () => {
  it("ActionBar hides CSV and TSV by default in MVP while keeping Open PDF, Copy image + citation and Copy link", () => {
    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <ActionBar item={TABLE_ITEM} hasCells />
      </SlotsContext.Provider>,
    )

    const pdfLink = screen.getByRole("link", { name: "Open PDF at p. 3" })
    expect(pdfLink.getAttribute("href")).toBe("/v1/documents/doc_1/versions/dv_1/pdf#page=3")
    expect(screen.getByRole("button", { name: "Copy image + citation" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy()
    expect(screen.queryByRole("link", { name: "CSV" })).toBeNull()
    expect(screen.queryByRole("link", { name: "TSV" })).toBeNull()
    expect(screen.queryByRole("button", { name: /Collect/ })).toBeNull()
  })

  it("ActionBar still supports isolated non-MVP CSV/TSV export links when showStructuredExports is enabled", () => {
    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <ActionBar item={TABLE_ITEM} hasCells showStructuredExports />
      </SlotsContext.Provider>,
    )

    expect(screen.getByRole("link", { name: "CSV" }).getAttribute("href")).toBe(
      "/v1/items/itm_tbl_1/export?format=csv&version=itv_tbl_1",
    )
    expect(screen.getByRole("link", { name: "TSV" }).getAttribute("href")).toBe(
      "/v1/items/itm_tbl_1/export?format=tsv&version=itv_tbl_1",
    )
  })

  it("ResultCard in list view omits CSV badge and avoids /data fetches for table rows", () => {
    const fetchSpy = vi.fn(() => Promise.resolve(Response.json({ table: { cells: [{ id: "c1" }] } })))
    vi.stubGlobal("fetch", fetchSpy)

    render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <table>
          <tbody>
            <tr>
              <ResultCard
                hit={TABLE_HIT}
                variant="row"
                tabStop
                showKind={false}
                hintId="hint"
                onOpen={vi.fn()}
                onKeyDown={vi.fn()}
                onFocusCard={vi.fn()}
              />
            </tr>
          </tbody>
        </table>
      </SlotsContext.Provider>,
    )

    expect(screen.queryByText("CSV")).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
