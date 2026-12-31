function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

const HOSTILE_SERIES_NAME = '<img src=x onerror="window.p5XssTriggered=1">Policy Rate'

const FIGURES = [
  {
    id: "chart-line",
    data: [
      {
        type: "scatter",
        mode: "lines+markers",
        name: escapeHtml(HOSTILE_SERIES_NAME),
        x: ["2022", "2023", "2024"],
        y: [4.25, 5.25, 4.75],
      },
    ],
    layout: { title: { text: "Line" }, width: 480, height: 300 },
  },
  {
    id: "chart-bar",
    data: [{ type: "bar", name: "GDP", x: ["US", "EA", "UK"], y: [2.1, 0.8, 1.1] }],
    layout: { title: { text: "Bar" }, width: 480, height: 300 },
  },
  {
    id: "chart-stacked_bar",
    data: [
      { type: "bar", name: "Core", x: ["Q1", "Q2"], y: [10, 12] },
      { type: "bar", name: "Other", x: ["Q1", "Q2"], y: [3, 4] },
    ],
    layout: { title: { text: "Stacked Bar" }, barmode: "stack", width: 480, height: 300 },
  },
  {
    id: "chart-area",
    data: [
      {
        type: "scatter",
        mode: "lines",
        fill: "tozeroy",
        name: "Reserves",
        x: [2021, 2022, 2023],
        y: [100, 110, 118],
      },
    ],
    layout: { title: { text: "Area" }, width: 480, height: 300 },
  },
  {
    id: "chart-scatter",
    data: [{ type: "scatter", mode: "markers", name: "OECD", x: [3.5, 4.2, 5.0], y: [2.8, 2.1, 1.7] }],
    layout: { title: { text: "Scatter" }, width: 480, height: 300 },
  },
  {
    id: "chart-pie",
    data: [{ type: "pie", labels: ["Equities", "Bonds", "Cash"], values: [55, 35, 10] }],
    layout: { title: { text: "Pie" }, width: 480, height: 300 },
  },
  {
    id: "chart-dual_axis",
    data: [
      { type: "scatter", mode: "lines", name: "Yield", x: ["Jan", "Feb", "Mar"], y: [4.1, 4.3, 4.2] },
      {
        type: "scatter",
        mode: "lines",
        name: "Spread",
        x: ["Jan", "Feb", "Mar"],
        y: [110, 105, 112],
        yaxis: "y2",
      },
    ],
    layout: {
      title: { text: "Dual Axis" },
      yaxis: { title: { text: "%" } },
      yaxis2: { title: { text: "bp" }, overlaying: "y", side: "right" },
      width: 480,
      height: 300,
    },
  },
  {
    id: "chart-combo",
    data: [
      { type: "bar", name: "Volume", x: ["2022", "2023", "2024"], y: [50, 62, 70] },
      {
        type: "scatter",
        mode: "lines+markers",
        name: "Margin",
        x: ["2022", "2023", "2024"],
        y: [18.5, 19.2, 20.1],
        yaxis: "y2",
      },
    ],
    layout: {
      title: { text: "Combo" },
      yaxis: { title: { text: "Units" } },
      yaxis2: { title: { text: "%" }, overlaying: "y", side: "right" },
      width: 480,
      height: 300,
    },
  },
]

const PLOT_CONFIG = { displayModeBar: false, responsive: false }

async function renderMatrix() {
  const doc = globalThis.document
  const plotly = globalThis.Plotly
  for (const fig of FIGURES) {
    const el = doc.getElementById(fig.id)
    if (el) {
      await plotly.newPlot(el, fig.data, fig.layout, PLOT_CONFIG)
    }
  }
  const main = doc.getElementById("matrix")
  if (main) {
    main.setAttribute("data-p5-ready", "true")
  }
}

void renderMatrix()
