import http from "node:http"
import https from "node:https"
import net, { type AddressInfo } from "node:net"

import { describe, expect, it } from "vitest"

import { spawnGuarded } from "../../helpers/spawn"

async function assertOfflineGuard(tier: string): Promise<void> {
  await expect(fetch("https://example.invalid/unit")).rejects.toThrow(/offline|network/i)

  expect(() => {
    http.request("http://example.invalid/test")
  }).toThrow(/offline|network/i)

  expect(() => {
    https.request("https://example.invalid/test")
  }).toThrow(/offline|network/i)

  expect(() => {
    const sock = new net.Socket()
    sock.connect({ host: "example.invalid", port: 80 })
  }).toThrow(/offline|network/i)

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end(`ok:${tier}`)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve()
    })
  })
  try {
    const { port } = server.address() as AddressInfo
    const resp = await fetch(`http://127.0.0.1:${String(port)}/`)
    expect(resp.status).toBe(200)
    expect(await resp.text()).toBe(`ok:${tier}`)

    await new Promise<void>((resolve, reject) => {
      const sock = new net.Socket()
      sock.once("connect", () => {
        sock.destroy()
        resolve()
      })
      sock.once("error", reject)
      sock.connect({ host: "127.0.0.1", port })
    })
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

  const child = spawnGuarded(process.execPath, [
    "-e",
    "fetch('https://example.invalid/child').then(() => process.exit(2)).catch((e) => { console.error(e.message); process.exit(0) })",
  ])
  expect(child.status).toBe(0)
  expect(child.stderr).toMatch(/offline|network/i)
}

describe("offline guard (unit)", () => {
  it("AC-8: the unit tier runs with fetch, http, https and net sockets stubbed to throw", async () => {
    await assertOfflineGuard("unit")
  })
})
