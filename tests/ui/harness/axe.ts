import AxeBuilder from "@axe-core/playwright"
import type { Page } from "@playwright/test"

export const AXE_TAGS = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
  "best-practice",
] as const

export async function runAxe(page: Page) {
  // Contrast measured mid-fade reads blended colours, so let transitions settle first.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
        .map((a) => a.finished),
    ),
  )
  return new AxeBuilder({ page }).withTags([...AXE_TAGS]).analyze()
}
