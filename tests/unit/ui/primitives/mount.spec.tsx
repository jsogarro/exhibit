import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"

describe("ui project jsdom mount", () => {
  it("ui project: a component mounts in jsdom and is queried by role", () => {
    render(
      <section aria-label="Mount probe">
        <button type="button">Probe action</button>
      </section>,
    )
    expect(screen.getByRole("button", { name: "Probe action" })).toBeTruthy()
  })
})
