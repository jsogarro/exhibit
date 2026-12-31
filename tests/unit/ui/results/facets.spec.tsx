import { fireEvent, render, screen, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import { EditionRange } from "../../../../ui/results/EditionRange"
import { ReportFacet } from "../../../../ui/results/ReportFacet"
import { FacetGroup } from "../../../../ui/results/FacetGroup"
import { FacetRail } from "../../../../ui/results/FacetRail"
import type { Facets } from "../../../../ui/results/api"
import { chipSpecs } from "../../../../ui/results/chips"

const FACETS: Facets = {
  kinds: { chart: 23, table: 7 },
  documents: [
    { id: "doc_1", title: "Financial Stability Report", count: 12 },
    { id: "doc_2", title: "Bank Lending Survey", count: 18 },
  ],
  publishers: [{ id: "pub_1", name: "Fed", count: 30 }],
  series: [{ id: "pser_1", publisherId: "pub_1", name: "FSR", count: 30 }],
  editions: [
    { period: "2023-05-01", count: 6 },
    { period: "2023-11-01", count: 6 },
    { period: "2024-05-01", count: 6 },
    { period: "2024-11-01", count: 6 },
    { period: "2025-11-01", count: 6 },
  ],
}

const EDITIONS = ["2023-05", "2023-11", "2024-05", "2024-11", "2025-11"]

describe("facets", () => {
  it("uses a reader-facing report label while the selected document is unavailable", () => {
    expect(chipSpecs({ doc: "doc_missing" }, null)).toEqual([{ id: "doc", label: "Report" }])
    render(<ReportFacet documents={[{ id: "doc_missing", title: null, count: 1 }]} selected={undefined} onSelect={vi.fn()} />)
    expect(screen.getByRole("radio", { name: "Report 1" })).toBeTruthy()
  })
  it("groups reports by their library series while keeping whole-filter counts", () => {
    render(<ReportFacet documents={FACETS.documents} seriesByDocument={new Map([["doc_1", "FSR"], ["doc_2", "BLS"]])} selected={undefined} onSelect={vi.fn()} />)
    const series = screen.getByRole("group", { name: "BLS" })
    expect(within(series).getByRole("radio", { name: "Bank Lending Survey 18" })).toBeTruthy()
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Financial" } })
    expect(screen.queryByRole("group", { name: "BLS" })).toBeNull()
  })

  it("FacetGroup and EditionRange: one fieldset per facet with its legend; the two sliders and the From/To selects stay in sync; From never passes To; arrows step one edition", () => {
    // One fieldset per facet, each with its legend, counts from the response.
    const onSelect = vi.fn()
    render(
      <FacetRail
        facets={FACETS}
        params={{}}
        onChange={onSelect}
      />,
    )
    const groups = screen.getAllByRole("group")
    expect(groups.map((g) => g.tagName)).toEqual(Array(groups.length).fill("FIELDSET"))
    for (const legend of ["Type", "Publisher", "Series", "Report", "Edition date"]) {
      expect(screen.getByRole("group", { name: legend })).toBeTruthy()
    }
    expect(within(screen.getByRole("group", { name: "Type" })).getByRole("radio", { name: /Charts/ }).closest("label")?.textContent).toContain("23")
    expect(within(screen.getByRole("group", { name: "Type" })).getByRole("radio", { name: /Tables/ }).closest("label")?.textContent).toContain("7")
    fireEvent.click(within(screen.getByRole("group", { name: "Type" })).getByRole("radio", { name: /Tables/ }))
    expect(onSelect).toHaveBeenLastCalledWith({ kind: "table" })
  })

  it("FacetGroup: single-select radios with an All option that clears the facet", () => {
    const onSelect = vi.fn()
    render(
      <FacetGroup
        legend="Type"
        name="kind"
        selected="table"
        options={[{ value: "chart", label: "Charts", count: 3 }, { value: "table", label: "Tables", count: 2 }]}
        onSelect={onSelect}
      />,
    )
    expect(screen.getByRole<HTMLInputElement>("radio", { name: /Tables/ }).checked).toBe(true)
    fireEvent.click(screen.getByRole("radio", { name: /All/ }))
    expect(onSelect).toHaveBeenCalledWith(undefined)
  })

  it("EditionRange: the sliders and the From/To selects show the same editions and step one edition per arrow", () => {
    const onChange = vi.fn()
    const { rerender } = render(<EditionRange editions={EDITIONS} from="2023-11" to="2024-11" onChange={onChange} />)
    const [fromThumb, toThumb] = screen.getAllByRole("slider")
    expect(fromThumb.getAttribute("aria-valuetext")).toBe("Nov 2023")
    expect(toThumb.getAttribute("aria-valuetext")).toBe("Nov 2024")
    expect(screen.getByLabelText<HTMLSelectElement>("From").value).toBe("2023-11")
    expect(screen.getByLabelText<HTMLSelectElement>("To").value).toBe("2024-11")

    fireEvent.keyDown(fromThumb, { key: "ArrowRight" })
    expect(onChange).toHaveBeenLastCalledWith({ from: "2024-05", to: "2024-11" })
    fireEvent.keyDown(toThumb, { key: "ArrowRight" })
    expect(onChange).toHaveBeenLastCalledWith({ from: "2023-11" })
    fireEvent.keyDown(fromThumb, { key: "ArrowLeft" })
    expect(onChange).toHaveBeenLastCalledWith({ to: "2024-11" })

    // Controlled: the selects follow the slider props.
    rerender(<EditionRange editions={EDITIONS} from="2024-05" to="2025-11" onChange={onChange} />)
    expect(screen.getByLabelText<HTMLSelectElement>("From").value).toBe("2024-05")
    expect(screen.getAllByRole("slider")[0].getAttribute("aria-valuetext")).toBe("May 2024")
  })

  it("EditionRange: From never passes To, whichever control moves", () => {
    const onChange = vi.fn()
    render(<EditionRange editions={EDITIONS} from="2024-05" to="2024-05" onChange={onChange} />)
    const [fromThumb, toThumb] = screen.getAllByRole("slider")
    fireEvent.keyDown(fromThumb, { key: "ArrowRight" })
    fireEvent.keyDown(toThumb, { key: "ArrowLeft" })
    expect(onChange).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2025-11" } })
    expect(onChange).toHaveBeenLastCalledWith({ from: "2024-05", to: "2024-05" })
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2023-05" } })
    expect(onChange).toHaveBeenLastCalledWith({ from: "2024-05", to: "2024-05" })
  })

  it("EditionRange: the full range is no filter", () => {
    const onChange = vi.fn()
    render(<EditionRange editions={EDITIONS} from="2023-11" to="2025-11" onChange={onChange} />)
    fireEvent.keyDown(screen.getAllByRole("slider")[0], { key: "Home" })
    expect(onChange).toHaveBeenLastCalledWith({})
  })
})
