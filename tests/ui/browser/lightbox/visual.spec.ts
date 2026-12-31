import { expect, test } from "../../harness/fixtures"
import { expectCleanState } from "../../harness/clean-state"
import { LIGHTBOX_STATES } from "../../states/lightbox"

for (const state of LIGHTBOX_STATES) {
  test("lightbox visual state " + state.id, async ({ page, uiServer, authenticatedPage, telemetry }) => {
    expect(authenticatedPage).toBe(true)
    await page.goto(uiServer.url + state.url, { waitUntil: "domcontentloaded" })
    await state.prepare?.(page)
    await expectCleanState(page, state.id, { ready: state.ready, telemetry })
  })
}
