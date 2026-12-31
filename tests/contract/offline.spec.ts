import http from "node:http"
import https from "node:https"
import net, { type AddressInfo } from "node:net"

import { describe, expect, it } from "vitest"

import { spawnGuarded } from "../helpers/spawn"

describe("offline guard (contract)", () => {
  it("AC-8: the contract tier runs with fetch, http, https and net sockets stubbed to throw", async () => {
    await expect(fetch("https://example.invalid/contract")).rejects.toThrow(/offline|network/i)
    expect(() => http.request("http://example.invalid/")).toThrow(/offline|network/i)
    expect(() => https.request("https://example.invalid/")).toThrow(/offline|network/i)
    expect(() => {
      new net.Socket().connect({ host: "example.invalid", port: 443 })
    }).toThrow(/offline|network/i)

    const server = http.createServer((_req, res) => {
      res.writeHead(200)
      res.end("ok:contract")
    })
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve()
      })
    })
    try {
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${String(port)}/`)
      expect(await res.text()).toBe("ok:contract")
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
      "import('node:https').then((m) => { try { m.request('https://example.invalid'); process.exit(2); } catch (e) { console.error(e.message); process.exit(0); } })",
    ])
    expect(child.status).toBe(0)
    expect(child.stderr).toMatch(/offline|network/i)
  })
})
