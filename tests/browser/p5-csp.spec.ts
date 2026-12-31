import { expect, test } from "@playwright/test"

import { startPlotlyCspServer } from "../../bench/plotly-csp/server"
import { CHART_SHAPES } from "../../core/domain/charts/inputs"
import { requireChromium } from "../helpers/require-chromium"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") {
      return true
    }
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

test("AC-65: the chart-type matrix renders every helper shape under default-src 'self' with zero CSP violations", async ({
  page,
}) => {
  requireChromium()
  // Under heavy host load, browser start-up and the 1 MB Plotly bundle alone can exceed the 30 s default.
  test.setTimeout(120_000)

  const nonSelfRequests: string[] = []
  await page.route("**/*", (route) => {
    const url = route.request().url()
    if (!isLoopbackUrl(url)) {
      nonSelfRequests.push(url)
      return route.abort("blockedbyclient")
    }
    return route.continue()
  })

  await page.addInitScript(() => {
    const bag = window as unknown as {
      p5CspViolations?: { violatedDirective: string; blockedURI: string }[]
    }
    bag.p5CspViolations = []
    document.addEventListener("securitypolicyviolation", (ev) => {
      bag.p5CspViolations?.push({
        violatedDirective: ev.violatedDirective,
        blockedURI: ev.blockedURI,
      })
    })
  })

  const server = await startPlotlyCspServer(0)
  try {
    const response = await page.goto(server.url, { waitUntil: "load" })
    expect(response?.status()).toBe(200)
    expect(response?.headers()["content-security-policy"]).toBe("default-src 'self'")

    await page.waitForSelector('main[data-p5-ready="true"]', { timeout: 90_000 })

    for (const shape of CHART_SHAPES) {
      const svgCount = await page.locator(`#chart-${shape} svg.main-svg`).count()
      expect(svgCount, `shape ${shape} rendered Plotly SVG`).toBeGreaterThan(0)
      const traceCount = await page.locator(`#chart-${shape} g.trace, #chart-${shape} g.slice`).count()
      expect(traceCount, `shape ${shape} rendered trace elements`).toBeGreaterThan(0)
    }

    expect(await page.locator("img").count()).toBe(0)
    const xssTriggered = await page.evaluate(
      () => (window as unknown as { p5XssTriggered?: unknown }).p5XssTriggered !== undefined,
    )
    expect(xssTriggered).toBe(false)

    const violations = await page.evaluate(
      () =>
        (
          window as unknown as {
            p5CspViolations?: { violatedDirective: string; blockedURI: string }[]
          }
        ).p5CspViolations ?? [],
    )
    expect(violations).toEqual([])
    expect(nonSelfRequests).toEqual([])
  } finally {
    await server.close()
  }
})
