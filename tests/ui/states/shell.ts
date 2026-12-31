import type { Page } from "@playwright/test"

export type UiProjectName = "desktop-light" | "desktop-dark" | "narrow" | "voice"

export interface UiStateDefinition {
  readonly id: string
  readonly url: string
  readonly kind: "page" | "overlay" | "route"
  readonly ready: string
  readonly projects?: readonly UiProjectName[]
  readonly readyByProject?: Readonly<Partial<Record<UiProjectName, string>>>
  readonly unauthenticated?: boolean
  readonly prepare?: (page: Page) => Promise<void>
}

export const SHELL_STATES: readonly UiStateDefinition[] = [
  {
    id: "X1",
    url: "/settings/appearance",
    kind: "route",
    ready: '[data-testid="x1-page"]',
    unauthenticated: true,
  },
  {
    id: "shell-sheet",
    url: "/settings/appearance",
    kind: "overlay",
    ready: '[data-testid="shortcut-sheet"][open]',
    prepare: async (page) => {
      await page.locator("main h1").click()
      await page.keyboard.press("?")
    },
  },
]
