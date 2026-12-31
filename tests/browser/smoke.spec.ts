import http from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test } from "@playwright/test"

import { requireChromium } from "../helpers/require-chromium"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === "about:" || parsed.protocol === "data:") {
      return true
    }
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

test("tooling: the browser tier launches the headless shell and the loopback guard blocks a non-loopback request", async ({
  page,
}) => {
  requireChromium()

  const blockedUrls: string[] = []
  await page.route("**/*", (route) => {
    const url = route.request().url()
    if (!isLoopbackUrl(url)) {
      blockedUrls.push(url)
      return route.abort("blockedbyclient")
    }
    return route.continue()
  })

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end("<!doctype html><html><body><h1>smoke</h1></body></html>")
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve()
    })
  })

  try {
    const { port } = server.address() as AddressInfo
    await page.goto(`http://127.0.0.1:${String(port)}/`)
    await expect(page.locator("h1")).toHaveText("smoke")

    const remoteBlocked = await page.evaluate(async () => {
      try {
        await fetch("https://example.invalid/blocked")
        return false
      } catch {
        return true
      }
    })
    expect(remoteBlocked).toBe(true)
    expect(blockedUrls).toContain("https://example.invalid/blocked")
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      })
    })
  }
})
