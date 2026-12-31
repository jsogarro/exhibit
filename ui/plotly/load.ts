export interface PlotlyStrictApi {
  newPlot(
    root: HTMLElement,
    data: readonly Record<string, unknown>[],
    layout?: Readonly<Record<string, unknown>>,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<HTMLElement>
  react?(
    root: HTMLElement,
    data: readonly Record<string, unknown>[],
    layout?: Readonly<Record<string, unknown>>,
    config?: Readonly<Record<string, unknown>>,
  ): Promise<HTMLElement>
  relayout?(root: HTMLElement, update: Readonly<Record<string, unknown>>): Promise<HTMLElement>
  purge?(root: HTMLElement): void
}

const PLOTLY_GLOBAL_STYLE_ID = "plotly.js-style-global"
const PLOTLY_MAPLIBRE_STYLE_ID = "17ae9e42e4fa3e7c06fe95ec91b1119e5a4c05dc79afabe050bbaba88da47580"

function ensurePlotlyCspPlaceholders(): void {
  if (typeof document === "undefined") return
  if (!document.getElementById(PLOTLY_GLOBAL_STYLE_ID)) {
    const marker = document.createElement("meta")
    marker.id = PLOTLY_GLOBAL_STYLE_ID
    marker.className = "no-inline-styles"
    document.head.appendChild(marker)
  }
  if (!document.getElementById(PLOTLY_MAPLIBRE_STYLE_ID)) {
    const marker = document.createElement("meta")
    marker.id = PLOTLY_MAPLIBRE_STYLE_ID
    document.head.appendChild(marker)
  }
}

let cachedPlotlyPromise: Promise<PlotlyStrictApi> | null = null

export function loadPlotlyStrict(): Promise<PlotlyStrictApi> {
  ensurePlotlyCspPlaceholders()
  cachedPlotlyPromise ??= (async () => {
    // @ts-expect-error -- plotly.js-strict-dist-min ships JS without TypeScript declarations
    const mod = (await import("plotly.js-strict-dist-min")) as {
      readonly default?: PlotlyStrictApi
    } & PlotlyStrictApi
    return mod.default ?? mod
  })()
  return cachedPlotlyPromise
}
