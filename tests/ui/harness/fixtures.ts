import { test as base, expect } from "@playwright/test"

import { startUiServer, type UiServerHandle } from "../server/start"
import { collect, login, type CollectedTelemetry } from "./clean-state"

export interface FreshRootOptions {
  readonly seeds?: readonly string[]
  readonly empty?: boolean
  readonly env?: Readonly<Record<string, string>>
}

export interface UiTestFixtures {
  readonly mutates: boolean
  readonly telemetry: CollectedTelemetry
  readonly authenticatedPage: boolean
  readonly freshRoot: (opts?: FreshRootOptions) => Promise<UiServerHandle>
}

export interface UiWorkerFixtures {
  readonly uiServer: UiServerHandle
}

export const test = base.extend<UiTestFixtures, UiWorkerFixtures>({
  mutates: [false, { option: true }],

  uiServer: [
    async ({ browserName }, use) => {
      expect(browserName).toBeTruthy()
      const server = await startUiServer({
        templateRoot: process.env.EXHIBIT_UI_TEMPLATE_ROOT,
        configDir: process.env.EXHIBIT_UI_CONFIG_DIR,
      })
      try {
        await use(server)
      } finally {
        await server.stop()
      }
    },
    { scope: "worker" },
  ],

  telemetry: async ({ page, uiServer }, use) => {
    const t = await collect(page, uiServer.url)
    await use(t)
  },

  authenticatedPage: async ({ page, uiServer, telemetry, mutates }, use) => {
    const beforeDigest = mutates ? null : await uiServer.control.digest()
    await login(page, uiServer.tokenUrl)
    telemetry.reset()
    await use(true)
    if (beforeDigest) {
      const afterDigest = await uiServer.control.digest()
      expect(afterDigest.heldReservations, "held usage_reservation rows leaked").toBe(0)
      expect(
        afterDigest.hash,
        `Shared catalog mutated without mutates: true (changed tables: ${afterDigest.changedFrom(beforeDigest).join(", ")})`,
      ).toBe(beforeDigest.hash)
    }
  },

  freshRoot: async ({ browser }, use) => {
    expect(browser.isConnected()).toBe(true)
    const handles: UiServerHandle[] = []
    await use(async (opts: FreshRootOptions = {}) => {
      const srv = await startUiServer({
        configDir: process.env.EXHIBIT_UI_CONFIG_DIR,
        seeds: opts.seeds,
        empty: opts.empty,
        env: opts.env,
      })
      handles.push(srv)
      return srv
    })
    for (const h of handles) {
      await h.stop()
    }
  },
})

export { expect }
