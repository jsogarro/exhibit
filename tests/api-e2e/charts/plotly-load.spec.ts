import { existsSync, readdirSync } from "node:fs"
import * as path from "node:path"

import { chromium } from "@playwright/test"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { LOCAL_TOKEN_COOKIE } from "../../../core/application/local/token"
import { startBuiltServer, type BuiltServerHandle } from "../../helpers/built-server"

describe("api-e2e/charts/plotly-load", () => {
  let server: BuiltServerHandle | undefined

  beforeAll(async () => {
    server = await startBuiltServer({ appDir: process.cwd() })
  }, 60_000)

  afterAll(async () => {
    await server?.stop()
  })

  it("AC-65: the Plotly loader's chunk loads under the page nonce with zero CSP violations and no file under public/", async () => {
    if (!server) throw new Error("Built server not started")

    // Verify no plotly file exists under public/
    const publicDir = path.join(process.cwd(), "public")
    if (existsSync(publicDir)) {
      const files = readdirSync(publicDir, { recursive: true }).map(String)
      expect(files.filter((f) => /plotly/i.test(f))).toEqual([])
    }

    // Verify HTML carries a CSP nonce and script tags carry that nonce
    const htmlRes = await fetch(`${server.url}/charts/matrix`, {
      headers: {
        cookie: `${LOCAL_TOKEN_COOKIE}=${server.token}`,
      },
    })
    expect(htmlRes.status).toBe(200)
    const csp = htmlRes.headers.get("content-security-policy") ?? ""
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1] ?? ""
    expect(nonce.length).toBeGreaterThan(0)
    const html = await htmlRes.text()
    const scriptTags = Array.from(html.matchAll(/<script\b[^>]*>/g), (m) => m[0])
    expect(scriptTags.length).toBeGreaterThan(0)
    for (const tag of scriptTags) {
      expect(tag).toContain(`nonce="${nonce}"`)
    }

    // Load the page in headless Chromium and confirm Plotly chunk loaded from /_next/static/ with zero CSP violations
    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      const chunkRequests: string[] = []
      page.on("request", (req) => {
        if (req.url().includes("/_next/static/chunks/")) {
          chunkRequests.push(req.url())
        }
      })
      await page.addInitScript(() => {
        const win = window as unknown as { cspViolations: string[] }
        win.cspViolations = []
        document.addEventListener("securitypolicyviolation", (e) => {
          win.cspViolations.push(`${e.violatedDirective}: ${e.blockedURI}`)
        })
      })

      await page.goto(`${server.url}/auth/local?token=${server.token}`)
      await page.goto(`${server.url}/charts/matrix`, { waitUntil: "networkidle" })
      await page.waitForSelector('main[data-chart-matrix-ready="true"]', { timeout: 20_000 })

      const domViolations = await page.evaluate(
        () => (window as unknown as { cspViolations: string[] }).cspViolations,
      )
      expect(domViolations).toEqual([])
      expect(chunkRequests.length).toBeGreaterThan(0)
    } finally {
      await browser.close()
    }
  }, 60_000)
})
