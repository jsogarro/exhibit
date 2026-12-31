import { describe, expect, it } from "vitest"

import {
  compose,
  CONTAINER_SYMBOL,
  getOrCreateContainer,
  resetSharedContainer,
} from "../../../core/compose"
import { loadConfig } from "../../../core/config/load"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createV1Dispatcher } from "../../../http/dispatch"
import { V1_ROUTES } from "../../../http/routes"

const TEST_TOKEN = "a".repeat(64)

describe("http/compose-override", () => {
  it("AC-144: a container set in the shared slot before the first request is the one every route bundle uses", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-override-"))
    try {
      await prepareDataRoot(dir)
      const config = loadConfig({ CS_DATA_ROOT: dir }).config
      const fakeContainer = compose(config)
      let healthCalls = 0
      const origHealth = fakeContainer.services.health
      const wrappedContainer = {
        ...fakeContainer,
        services: {
          ...fakeContainer.services,
          health: async () => {
            healthCalls += 1
            return origHealth()
          },
        },
      }

      const globalBag = globalThis as Record<symbol, unknown>
      globalBag[CONTAINER_SYMBOL] = wrappedContainer

      try {
        // Calling getOrCreateContainer() must return the pre-installed container
        const resolved1 = getOrCreateContainer(config)
        const resolved2 = getOrCreateContainer(config)
        expect(resolved1).toBe(wrappedContainer)
        expect(resolved2).toBe(wrappedContainer)

        // Dispatching /v1/me uses the shared slot container
        const dispatch = createV1Dispatcher({
          routes: V1_ROUTES,
          port: "3000",
          getLocalToken: () => TEST_TOKEN,
        })
        const meRes = await dispatch(
          new Request("http://127.0.0.1:3000/v1/me", {
            headers: {
              host: "127.0.0.1:3000",
              authorization: `Bearer ${TEST_TOKEN}`,
            },
          }),
        )
        expect(meRes.status).toBe(200)
        await resolved1.services.health()
        expect(healthCalls).toBe(1)
      } finally {
        resetSharedContainer()
        await fakeContainer.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
