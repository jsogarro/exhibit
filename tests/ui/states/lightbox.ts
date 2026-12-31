import type { Page } from "@playwright/test"
import { recordings } from "../fixtures/lightbox/recordings"
import type { UiStateDefinition } from "./shell"

export const excluded = [{ id: "L7", gap: "G5" }] as const

function state(id: string, [item, view]: [string, string], ready: string): UiStateDefinition {
  return {
    id, url: "/?item=" + item + "&v=" + view, kind: "overlay", ready,
    prepare: async (page: Page) => {
      await recordings(page)
      if (id === "L10") await page.route("**/v1/items/pending", () => { /* Remain pending until the page closes. */ })
      await page.reload({ waitUntil: "domcontentloaded" })
    },
  }
}

export const LIGHTBOX_STATES = [
  state("L1", ["chart", "crop"], "[data-zoom-stage] img"),
  state("L2", ["chart", "redraw"], ".js-plotly-plot .main-svg"),
  state("L3", ["chart", "page"], "[data-testid=region-outline]"),
  state("L6", ["cells", "crop"], 'a[href*="/pdf#page="]'),
  state("L8", ["older", "crop"], 'text="Open the current chart"'),
  state("L9", ["gone", "crop"], 'text="This chart is no longer in the library."'),
  state("L10", ["pending", "crop"], "[data-testid=loading-item]"),
] satisfies readonly UiStateDefinition[]
