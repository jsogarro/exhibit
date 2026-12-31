import { setTimeout as delay } from "node:timers/promises"
import type { Page } from "@playwright/test"

import { collect, expectCleanState, login } from "../../harness/clean-state"
import { test as base } from "../../harness/fixtures"

export { expect } from "../../harness/fixtures"

export async function serveCrop(page: Page, latency = 0) {
  await page.route("**/v1/items/*/crop*", async (route) => {
    if (latency) await delay(latency)
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="white"/><path d="M24 20V152H302" fill="none" stroke="#706c64"/><path d="M32 126L75 108L118 115L161 88L204 70L247 77L290 44" fill="none" stroke="#306878" stroke-width="4"/></svg>',
    })
  })
}

interface Gallery {
  open(query?: string): Promise<void>
  clean(state: string): Promise<void>
}

export const test = base.extend<{ gallery: Gallery }>({
  gallery: async ({ page, freshRoot }, use) => {
    const server = await freshRoot({ seeds: ["results"] })
    const telemetry = await collect(page, server.url)
    await serveCrop(page)
    await login(page, server.tokenUrl)
    telemetry.reset()
    await use({
      open: async (query = "") => { await page.goto(server.url + "/" + query, { waitUntil: "domcontentloaded" }) },
      clean: async (state) => { await expectCleanState(page, state, { telemetry }) },
    })
  },
})
