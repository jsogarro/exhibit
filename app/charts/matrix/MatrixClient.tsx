"use client"

import { useEffect, useState } from "react"

import { loadPlotlyStrict } from "../../../ui/plotly/load"

export interface MatrixFigureEntry {
  readonly shape: string
  readonly data: readonly Record<string, unknown>[]
  readonly layout: Readonly<Record<string, unknown>>
}

const PLOT_CONFIG = { displayModeBar: false, responsive: false } as const

export function MatrixClient({ figures }: { readonly figures: readonly MatrixFigureEntry[] }) {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let cancelled = false
    async function renderAll() {
      const plotly = await loadPlotlyStrict()
      for (const fig of figures) {
        if (cancelled) return
        const el = document.getElementById(`chart-${fig.shape}`)
        if (el) {
          await plotly.newPlot(el, fig.data, fig.layout, PLOT_CONFIG)
        }
      }
      if (!cancelled) {
        setReady(true)
      }
    }
    void renderAll()
    return () => {
      cancelled = true
    }
  }, [figures])

  return (
    <main id="chart-matrix" data-chart-matrix-ready={ready ? "true" : "false"}>
      <h1>Chart Type Matrix</h1>
      {figures.map((fig) => (
        <section key={fig.shape} data-shape={fig.shape}>
          <h2>{fig.shape}</h2>
          <div id={`chart-${fig.shape}`} />
        </section>
      ))}
    </main>
  )
}
