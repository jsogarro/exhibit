import { SOURCES_FIXTURE_TITLES } from "../../fixtures/sources/seed"
import { collect, expectCleanState, login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"
import { observeLiveRegion } from "../../harness/live"

test.describe("UI-52 Sources displayState words, tones, SSE resume, Retry page 47, and polling fallback", () => {
  test("UI-52: each displayState shows its words and tone; reading resumes after a forced disconnect without going backwards; Retry page 47 sends pages [47]; red only for failed and rejected", async ({
    freshRoot,
    page,
  }) => {
    const uiServer = await freshRoot()
    const telemetry = await collect(page, uiServer.url)
    await login(page, uiServer.tokenUrl)
    telemetry.reset()
    const live = observeLiveRegion(page)

    const sseLastEventIds: (string | null)[] = []
    const polledJobUrls: string[] = []
    let retryBody: { readonly pages?: readonly number[] } | null = null

    page.on("request", (req) => {
      const url = req.url()
      if (req.method() === "GET" && url.includes("/v1/jobs/") && url.endsWith("/events")) {
        sseLastEventIds.push(req.headers()["last-event-id"] ?? null)
      }
      if (req.method() === "GET" && /\/v1\/jobs\/job_[^/]+$/.test(url)) {
        polledJobUrls.push(url)
      }
      if (req.method() === "POST" && url.endsWith("/retry")) {
        retryBody = req.postDataJSON() as { readonly pages?: readonly number[] }
      }
    })

    await page.goto(`${uiServer.url}/sources`, { waitUntil: "domcontentloaded" })
    await expect(page.getByRole("heading", { level: 1, name: "Sources" })).toBeVisible()

    // 1. Check all 9 displayState words and computed tone colors (red ONLY for failed and rejected)
    const stateExpectations: readonly { readonly title: string; readonly state: string; readonly words: string }[] = [
      { title: SOURCES_FIXTURE_TITLES.awaitingStart, state: "awaiting_start", words: "Waiting for your OK" },
      { title: SOURCES_FIXTURE_TITLES.queued, state: "queued", words: "Queued" },
      { title: SOURCES_FIXTURE_TITLES.reading, state: "reading", words: "Reading…" },
      { title: SOURCES_FIXTURE_TITLES.needsReview, state: "needs_review", words: "Paused" },
      { title: SOURCES_FIXTURE_TITLES.searchable, state: "searchable", words: "Searchable now; full ranking in about a minute" },
      { title: SOURCES_FIXTURE_TITLES.ready, state: "ready", words: "Ready" },
      { title: SOURCES_FIXTURE_TITLES.readyWithSkipsFallback, state: "ready_with_skips", words: "Ready, some pages skipped." },
      { title: SOURCES_FIXTURE_TITLES.failed, state: "failed", words: "Failed. Nothing was saved." },
      { title: SOURCES_FIXTURE_TITLES.rejected, state: "rejected", words: "Not added." },
    ]

    for (const item of stateExpectations) {
      const row = page.locator('[data-testid="document-row"]').filter({ hasText: item.title })
      await expect(row).toContainText(item.words, { timeout: 15_000 })
    }

    // Verify computed colors: red (--bad) appears ONLY on failed and rejected; ready_with_skips is neutral
    const toneColors = await page.evaluate(() => {
      const probe = document.createElement("span")
      probe.style.color = "var(--bad)"
      document.body.appendChild(probe)
      const badColor = window.getComputedStyle(probe).color
      probe.remove()

      const results: Record<string, string> = {}
      for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-status-state]"))) {
        const state = el.getAttribute("data-status-state") ?? ""
        if (!results[state]) {
          results[state] = window.getComputedStyle(el).color
        }
      }
      return { badColor, results }
    })

    expect(toneColors.results.failed).toBe(toneColors.badColor)
    expect(toneColors.results.rejected).toBe(toneColors.badColor)
    for (const nonRed of ["awaiting_start", "queued", "reading", "needs_review", "searchable", "ready", "ready_with_skips"]) {
      expect(toneColors.results[nonRed], `${nonRed} must not render in red (--bad)`).not.toBe(toneColors.badColor)
    }

    await expectCleanState(page, "sources-all-states", {
      ready: '[data-testid="status-line-reading"]',
      telemetry,
    })

    // 2. Discover seeded reading jobs via API to drive control.emit and control.dropStreams
    const jobsList = await page.evaluate(async () => {
      const docsRes = await fetch("/v1/documents?limit=100")
      const docs = ((await docsRes.json()) as { readonly data: readonly { readonly id: string; readonly title: string }[] }).data
      const jobsRes = await fetch("/v1/jobs?limit=100")
      const jobs = ((await jobsRes.json()) as { readonly data: readonly { readonly id: string; readonly progress: { readonly documentId?: string } | null }[] }).data
      return { docs, jobs }
    })

    const primaryReadingDoc = jobsList.docs.find((d) => d.title === SOURCES_FIXTURE_TITLES.reading)
    const sixthReadingDoc = jobsList.docs.find((d) => d.title === SOURCES_FIXTURE_TITLES.extraStreaming[4])
    const primaryJob = jobsList.jobs.find((j) => j.progress?.documentId === primaryReadingDoc?.id)
    const sixthJob = jobsList.jobs.find((j) => j.progress?.documentId === sixthReadingDoc?.id)
    expect(primaryJob?.id).toBeTruthy()
    expect(sixthJob?.id).toBeTruthy()

    // Primary reading row starts as "Reading…" alone (no done/total yet, G16)
    const readingRow = page.locator('[data-testid="document-row"]').filter({ hasText: SOURCES_FIXTURE_TITLES.reading })
    await expect(readingRow).toContainText("Reading…")
    await expect(readingRow).not.toContainText("of 50 pages")

    // Emit initial progress (10 of 50 = 20%) -> appears and announces at 10% step via live region
    await uiServer.control.emit(primaryJob?.id ?? "", "job.progress", { done: 10, total: 50, unit: "pages" })
    await expect(readingRow).toContainText("10 of 50 pages", { timeout: 15_000 })
    await expect.poll(async () => (await live.read()).text, { timeout: 15_000 }).toContain("10 of 50 pages")

    // Force-disconnect the streaming socket through control.dropStreams()
    const dropped = await uiServer.control.dropStreams(`/v1/jobs/${primaryJob?.id ?? ""}/events`)
    expect(dropped.dropped).toBeGreaterThanOrEqual(1)

    // Emit next progress (20 of 50 = 40%); reconnect MUST send Last-Event-ID and count never goes backwards
    await uiServer.control.emit(primaryJob?.id ?? "", "job.progress", { done: 20, total: 50, unit: "pages" })
    await expect(readingRow).toContainText("20 of 50 pages", { timeout: 15_000 })
    expect(sseLastEventIds.includes("1")).toBe(true)

    // 3. ready_with_skips fallback shows Re-read; ready_with_skips with page 47 warning shows Retry page 47
    const skipsFallbackRow = page
      .locator('[data-testid="document-row"]')
      .filter({ hasText: SOURCES_FIXTURE_TITLES.readyWithSkipsFallback })
    await expect(skipsFallbackRow.getByRole("button", { name: "Re-read" })).toBeVisible()

    const skipsWarnRow = page
      .locator('[data-testid="document-row"]')
      .filter({ hasText: SOURCES_FIXTURE_TITLES.readyWithSkipsWarning })
    const retry47Btn = skipsWarnRow.getByRole("button", { name: "Retry page 47" })
    await expect(retry47Btn).toBeVisible()
    // Wait for Retry page 47 and its post-action refreshAll() to settle before emitting sixthJob's
    // terminal event; otherwise refreshAll() sees sixthJob already succeeded and prunes its poll slot
    // before the 5 s poll tick fires.
    const retryDone = page.waitForResponse(
      (res) => res.request().method() === "POST" && res.url().endsWith("/retry"),
    )
    const refreshDocsDone = page.waitForResponse(
      (res) => retryBody !== null && res.request().method() === "GET" && res.url().includes("/v1/documents?limit=100"),
    )
    const refreshJobsDone = page.waitForResponse(
      (res) => retryBody !== null && res.request().method() === "GET" && res.url().includes("/v1/jobs?limit=100"),
    )
    await retry47Btn.click()
    await Promise.all([retryDone, refreshDocsDone, refreshJobsDone])
    await expect(skipsWarnRow.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 })
    await expect.poll(() => retryBody).toEqual({ pages: [47] })

    // 4. Sixth active reading document updates via GET /v1/jobs/{id} polling (with 5 SSE streams open)
    await uiServer.control.emit(sixthJob?.id ?? "", "job.succeeded", {})
    const sixthRow = page
      .locator('[data-testid="document-row"]')
      .filter({ hasText: SOURCES_FIXTURE_TITLES.extraStreaming[4] })
    await expect(sixthRow).toContainText("Ready", { timeout: 20_000 })
    expect(polledJobUrls.some((u) => u.endsWith(`/v1/jobs/${sixthJob?.id ?? ""}`))).toBe(true)
  })
})
