import { ALL_DISPLAY_STATES } from "../../../ui/sources/status-line"
import type { UiStateDefinition } from "./shell"

const DISPLAY_STATE_ENTRIES: readonly UiStateDefinition[] = ALL_DISPLAY_STATES.map((state) => ({
  id: `sources-${state}`,
  url: "/sources",
  kind: "page" as const,
  ready: `[data-testid="status-line-${state}"]`,
}))

export const SOURCES_STATES: readonly UiStateDefinition[] = [
  {
    id: "sources-dropzone",
    url: "/sources",
    kind: "page",
    ready: '[data-testid="sources-dropzone"]',
  },
  {
    id: "sources-upload-errors",
    url: "/sources",
    kind: "page",
    ready: '[data-testid="upload-list"]',
    prepare: async (page) => {
      const input = page.locator('input[type="file"]')
      await input.setInputFiles({
        name: "not-a-pdf.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("PNG-fake-image-payload", "utf8"),
      })
      await page.getByTestId("upload-list").waitFor({ state: "visible" })
    },
  },
  ...DISPLAY_STATE_ENTRIES,
]
