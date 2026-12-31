import type { Page } from "@playwright/test"

export interface LiveRegionObserver {
  readonly read: () => Promise<{ readonly text: string; readonly seq: number }>
}

export function observeLiveRegion(page: Page): LiveRegionObserver {
  return {
    async read() {
      return page.evaluate(() => {
        const dialogRegion = document.querySelector<HTMLElement>('[data-testid="dialog-live-region"]')
        const layoutRegion = document.querySelector<HTMLElement>('[data-testid="layout-live-region"]')
        const region = dialogRegion ?? layoutRegion
        if (!region) {
          return { text: "", seq: 0 }
        }
        return {
          text: region.textContent.trim(),
          seq: Number(region.getAttribute("data-live-seq") ?? "0"),
        }
      })
    },
  }
}
