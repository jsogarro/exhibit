import { expect, it, vi } from "vitest"
import { drawFigure } from "../../../../ui/plotly/Redraw"

it("plotly: newPlot receives exactly the /plotly figure plus theme and config, interpolated points are hollow, and the config has displayModeBar false", async () => {
  const root = document.createElement("div")
  const plot = { newPlot: vi.fn().mockResolvedValue(root) }
  const trace = { x: ["A", "B"], y: [1, 2], marker: { symbol: ["circle", "circle-open"] } }
  const figure = { data: [trace], layout: { showlegend: false } }
  const template = { layout: { paper_bgcolor: "white" } }
  await drawFigure(plot, root, { figure, template })
  expect(plot.newPlot).toHaveBeenCalledWith(root, [trace], { ...figure.layout, template }, { displaylogo: false, displayModeBar: false, responsive: true })
  const [, traces] = plot.newPlot.mock.calls[0] as [HTMLElement, typeof figure.data]
  expect(traces[0].marker.symbol[1]).toBe("circle-open")
})
