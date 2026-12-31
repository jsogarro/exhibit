import type { Page } from "@playwright/test"
import type { SearchMeta } from "../../../ui/results/api"
import { searchMeta } from "../fixtures/results/responses"
import type { UiStateDefinition } from "./shell"

const query = "/?q=household+debt"
const grid = '[role="gridcell"]'

function metaState(id: string, meta: Partial<SearchMeta>, ready: string): UiStateDefinition {
  return { id, url: query, kind: "page", ready, prepare: async (page: Page) => {
    await searchMeta(page, meta)
    await page.reload({ waitUntil: "domcontentloaded" })
  } }
}

export const RESULTS_STATES: readonly UiStateDefinition[] = [
  { id: "R1", url: "/", kind: "page", ready: grid },
  { id: "R2", url: "/?view=list", kind: "page", ready: '[role="grid"][data-columns="1"]' },
  { id: "R3", url: "/?group=report", kind: "page", ready: '[data-testid="report-strip"]' },
  { id: "R4", url: query, kind: "page", ready: '[data-testid="results-skeleton"]', prepare: async (page) => {
    await page.route(/\/v1\/search(?:\?|$)/, () => { /* Hold the response while the state is inspected. */ })
    await page.reload({ waitUntil: "domcontentloaded" })
  } },
  { id: "R5", url: "/", kind: "page", ready: 'text="Showing keyword matches. Better ranking in a moment."', prepare: async (page) => {
    await page.route("**/v1/search", () => { /* Hold the response while the state is inspected. */ })
    await page.getByRole("combobox").first().fill("household")
  } },
  metaState("R6", { abstained: true }, 'text="Closest matches, may not be what you want"'),
  metaState("R7", { degraded: true, degradedReason: "timeout" }, 'text="Showing keyword matches; better ranking took too long."'),
  metaState("R8", { coverage: { keywordReady: 3, total: 3, vectorReady: 1 } }, 'text="2 reports are still being indexed; their charts match on keywords only."'),
  { id: "R9", url: "/?q=zzzzqx&kind=table", kind: "page", ready: 'text="Search all reports"' },
  { id: "R10", url: "/?q=zzzzqx", kind: "page", ready: '[data-testid="results-empty"]' },
  { id: "R11", url: query, kind: "page", ready: 'text="Try again"', prepare: async (page) => {
    await page.route(/\/v1\/search(?:\?|$)/, (route) => route.fulfill({ status: 500, json: { code: "internal", status: 500 } }))
    await page.reload({ waitUntil: "domcontentloaded" })
  } },
]
