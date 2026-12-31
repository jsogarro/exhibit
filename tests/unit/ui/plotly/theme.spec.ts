import { expect, it } from "vitest"
import { plotTheme } from "../../../../ui/plotly/theme"

it("theme: the template takes font, surface, grid, axis and c1–c6 from tokens and nothing else", () => {
  const axis = { gridcolor: "--chart-grid", linecolor: "--chart-axis", zerolinecolor: "--chart-axis" }
  expect(plotTheme(token => token)).toEqual({ layout: {
    font: { family: "--font-ui", color: "--chart-text" }, paper_bgcolor: "--surface", plot_bgcolor: "--surface",
    colorway: ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"], xaxis: axis, yaxis: axis,
  } })
})
