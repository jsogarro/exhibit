import { useEffect, useRef, useState } from "react"
import { buttonClass, itemPath, useItemResource, type Figures, type Item, type Plot } from "../lightbox/api"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import { DataTable } from "./DataTable"
import { loadPlotlyStrict, type PlotlyStrictApi } from "./load"
import { plotTheme } from "./theme"

type Figure = NonNullable<Plot["redraw"]>
export function drawFigure(api: PlotlyStrictApi, root: HTMLElement, { figure, template }: { figure: Figure; template: Record<string, unknown> }) {
  return api.newPlot(root, figure.data, { ...figure.layout, template }, { displaylogo: false, displayModeBar: false, responsive: true })
}

type Graph = HTMLDivElement & { _fullLayout?: Record<string, { range?: [number | string, number | string]; type?: string }> }
type PlotActions = PlotlyStrictApi & { downloadImage: (root: HTMLElement, options: { format: "png"; filename: string }) => Promise<unknown> }

function zoomRange(range: [number | string, number | string], type: string | undefined, factor: number) {
  const [start, end] = range.map(value => type === "date" ? new Date(value).getTime() : Number(value))
  const middle = (start + end) / 2
  const radius = (end - start) * factor
  const scaled = [middle - radius, middle + radius]
  return type === "date" ? scaled.map(value => new Date(value).toISOString()) : scaled
}

function zoomPlot(api: PlotlyStrictApi, node: Graph, action: "in" | "out" | "reset") {
  const changes: Record<string, unknown> = {}
  for (const axis of ["xaxis", "yaxis", "yaxis2"]) {
    const axes = Reflect.get(node, "_fullLayout")
    const scale = axes?.[axis]
    if (!scale?.range) continue
    if (action === "reset") changes[axis + ".autorange"] = true
    else changes[axis + ".range"] = zoomRange(scale.range, scale.type, action === "in" ? 0.4 : 0.625)
  }
  return api.relayout?.(node, changes)
}

function PlotArea({ figure, title }: { figure: Figure; title: string }) {
  const node = useRef<Graph>(null)
  const api = useRef<PlotActions | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    const root = node.current
    if (!root) return
    let disposed = false
    const template = () => plotTheme(token => getComputedStyle(root).getPropertyValue(token).trim())
    const render = async () => {
      const loaded = await loadPlotlyStrict()
      if (disposed) return
      api.current = loaded as PlotActions
      await drawFigure(loaded, root, { figure, template: template() })
    }
    const themeChanged = () => {
      void api.current?.relayout?.(root, { template: template() })
    }
    const observer = new MutationObserver(themeChanged)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
    const dark = matchMedia("(prefers-color-scheme: dark)")
    dark.addEventListener("change", themeChanged)
    void render().catch(() => { if (!disposed) setError(true) })
    return () => {
      disposed = true
      observer.disconnect()
      dark.removeEventListener("change", themeChanged)
      api.current?.purge?.(root)
      api.current = null
    }
  }, [figure])
  const action = (name: "in" | "out" | "reset" | "download") => {
    if (!api.current || !node.current) return
    if (name === "download") void api.current.downloadImage(node.current, { format: "png", filename: "redraw" })
    else void zoomPlot(api.current, node.current, name)
  }
  return <><div ref={node} role="img" aria-label={title} className="h-[min(52vh,540px)] w-full min-w-0" />
    {error && <p>The redraw could not be displayed.</p>}
    <div className="flex flex-wrap gap-2">{(["in", "out", "reset", "download"] as const).map(name =>
      <button type="button" key={name} data-plot-action={name} className={buttonClass} onClick={() => { action(name) }}>{words[name]}</button>)}</div></>
}

export function Redraw({ item, data, open }: { item: Item; data?: Figures; open: (target: string) => void }) {
  const plot = useItemResource<Plot>(itemPath(item.itemId, "/plotly", new URLSearchParams({ version: item.itemVersionId })))
  const [table, setTable] = useState(false)
  if (!plot) return <p role="status">Loading redraw…</p>
  if (!plot.value?.redraw) return <p>{words.noRedraw}. {plot.value?.redrawReason && words[plot.value.redrawReason]}</p>
  return <div id={table ? "observations" : "redraw"}>{table ? <DataTable data={data} open={open} /> : <PlotArea title={item.title} figure={plot.value.redraw} />}
    <p className="text-sm text-muted">{words.hollow}</p>
    <a href={table ? "#redraw" : "#observations"} className="inline-flex min-h-11 items-center text-accent-ink underline"
      onClick={() => { setTable(!table) }}>{table ? "View redraw" : words.table}</a></div>
}
