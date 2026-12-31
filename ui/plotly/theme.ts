export function plotTheme(read: (token: string) => string) {
  const axis = { gridcolor: read("--chart-grid"), linecolor: read("--chart-axis"), zerolinecolor: read("--chart-axis") }
  return { layout: {
    font: { family: read("--font-ui"), color: read("--chart-text") },
    paper_bgcolor: read("--surface"), plot_bgcolor: read("--surface"),
    colorway: [1, 2, 3, 4, 5, 6].map(index => read("--c" + String(index))), xaxis: axis, yaxis: axis,
  } }
}
