import type { Page } from "@playwright/test"

import type { SearchMeta, SearchPayload } from "../../../../ui/results/api"

export async function searchMeta(page: Page, meta: Partial<SearchMeta>) {
  await page.route(/\/v1\/search(?:\?|$)/, async (route) => {
    const response = await route.fetch()
    const payload = await response.json() as SearchPayload
    await route.fulfill({ response, json: { ...payload, meta: { ...payload.meta, ...meta } } })
  })
}

export async function invalidateNextCursor(page: Page) {
  await page.route("**/v1/items?**cursor=*", (route) => route.fulfill({
    status: 400,
    contentType: "application/problem+json",
    json: { code: "invalid_cursor", status: 400, title: "Invalid cursor" },
  }), { times: 1 })
}
