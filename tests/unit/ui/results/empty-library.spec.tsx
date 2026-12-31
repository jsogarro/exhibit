import { render, screen, within } from "@testing-library/react"
import { createRef } from "react"
import { describe, expect, it, vi } from "vitest"

import { ResultRegion } from "../../../../ui/results/ResultRegion"
import { EmptyState } from "../../../../ui/results/ResultStatus"
import { createSearchController } from "../../../../ui/results/search-controller"
import { INITIAL_STATE } from "../../../../ui/results/search-state"
import { EMPTY_SLOTS, SlotsContext } from "../../../../ui/shell/slot-types"

describe("empty library onboarding vs filtered zero results", () => {
  it("EmptyState renders an Add PDFs CTA linking to /sources when unfiltered and empty", () => {
    render(<EmptyState params={{}} onClearAll={vi.fn()} onPickTitle={vi.fn()} />)
    const empty = screen.getByTestId("empty-library")
    const cta = within(empty).getByRole("link", { name: "Add PDFs" })
    expect(cta.getAttribute("href")).toBe("/sources")
    expect(screen.queryByText("No charts match these filters.")).toBeNull()
    expect(screen.queryByText('No charts match "".')).toBeNull()
  })

  it("EmptyState keeps filtered zero results distinct from an empty library", () => {
    render(<EmptyState params={{ kind: "table" }} onClearAll={vi.fn()} onPickTitle={vi.fn()} />)
    expect(screen.getByText("No charts match these filters.")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Search all reports" })).toBeTruthy()
    expect(screen.queryByTestId("empty-library")).toBeNull()
    expect(screen.queryByRole("link", { name: "Add PDFs" })).toBeNull()
  })

  it("EmptyState keeps zero-match query results distinct from an empty library", () => {
    render(<EmptyState params={{ q: "zzzzqx" }} onClearAll={vi.fn()} onPickTitle={vi.fn()} />)
    expect(screen.getByText('No charts match "zzzzqx".')).toBeTruthy()
    expect(screen.queryByTestId("empty-library")).toBeNull()
  })

  it("ResultRegion renders the empty-library Add PDFs CTA immediately during SSR when initialEmptyLibrary is true and no query/filter is active", () => {
    const controller = createSearchController()
    const flow = {
      boxKey: 0,
      onEnterUrl: vi.fn(),
      onTyping: vi.fn(),
      change: vi.fn(),
      settleTyped: vi.fn(),
    }
    const { rerender } = render(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <ResultRegion
          params={{}}
          controller={controller}
          state={INITIAL_STATE}
          flow={flow}
          inputRef={createRef<HTMLInputElement>()}
          onOpen={vi.fn()}
          initialEmptyLibrary={true}
        />
      </SlotsContext.Provider>,
    )

    const empty = screen.getByTestId("empty-library")
    expect(within(empty).getByRole("link", { name: "Add PDFs" }).getAttribute("href")).toBe("/sources")
    expect(screen.queryByTestId("results-skeleton")).toBeNull()

    rerender(
      <SlotsContext.Provider value={EMPTY_SLOTS}>
        <ResultRegion
          params={{ kind: "table" }}
          controller={controller}
          state={INITIAL_STATE}
          flow={flow}
          inputRef={createRef<HTMLInputElement>()}
          onOpen={vi.fn()}
          initialEmptyLibrary={true}
        />
      </SlotsContext.Provider>,
    )
    expect(screen.queryByTestId("empty-library")).toBeNull()
    expect(screen.getByTestId("results-skeleton")).toBeTruthy()
    controller.dispose()
  })
})
