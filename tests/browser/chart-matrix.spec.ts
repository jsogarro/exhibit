import { expect, test } from "@playwright/test"

import { CHART_SHAPES } from "../../core/domain/charts/inputs"
import { startBuiltServer } from "../helpers/built-server"
import { requireChromium } from "../helpers/require-chromium"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function isLoopbackUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl)
  if (!parsed) return false
  if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return true
  }
  return LOOPBACK_HOSTS.has(parsed.hostname)
}

test("AC-65: the chart-type matrix renders every helper shape with the strict bundle under default-src 'self' with zero CSP violations and zero non-self requests even with a hostile series name", async ({
  page,
}) => {
  requireChromium()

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
      matrixCspViolations?: { violatedDirective: string; blockedURI: string }[]
    }
    bag.matrixCspViolations = []
    document.addEventListener("securitypolicyviolation", (ev) => {
      bag.matrixCspViolations?.push({
        violatedDirective: ev.violatedDirective,
        blockedURI: ev.blockedURI,
      })
    })
  })

  const server = await startBuiltServer({ appDir: process.cwd() })
  try {
    await page.goto(`${server.url}/auth/local?token=${server.token}`)

    const response = await page.goto(`${server.url}/charts/matrix`, { waitUntil: "networkidle" })
    expect(response?.status()).toBe(200)
    expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'")

    await page.waitForSelector('main[data-chart-matrix-ready="true"]', { timeout: 20_000 })

    for (const shape of CHART_SHAPES) {
      const svgCount = await page.locator(`#chart-${shape} svg.main-svg`).count()
      expect(svgCount, `shape ${shape} rendered Plotly SVG`).toBeGreaterThan(0)
      const traceCount = await page.locator(`#chart-${shape} g.trace, #chart-${shape} g.slice`).count()
      expect(traceCount, `shape ${shape} rendered trace elements`).toBeGreaterThan(0)
    }

    expect(await page.locator("img").count()).toBe(0)
    const xssTriggered = await page.evaluate(
      () => (window as unknown as { matrixXssTriggered?: unknown }).matrixXssTriggered !== undefined,
    )
    expect(xssTriggered).toBe(false)

    const violations = await page.evaluate(
      () =>
        (
          window as unknown as {
            matrixCspViolations?: { violatedDirective: string; blockedURI: string }[]
          }
        ).matrixCspViolations ?? [],
    )
    expect(violations).toEqual([])
    expect(nonSelfRequests).toEqual([])
  } finally {
    await server.stop()
  }
})
