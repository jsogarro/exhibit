import { login } from "../../harness/clean-state"
import { expect, test } from "../../harness/fixtures"
import { awaitAllStarts } from "../../server/listen"

test.describe("UI test server concurrent ephemeral port binding", () => {
  test("harness: concurrent servers bind unique loopback ports on port 0 with matching auth, origin boundary and control endpoints", async ({
    freshRoot,
    page,
  }) => {
    const servers = await awaitAllStarts([
      freshRoot({ empty: true }),
      freshRoot({ empty: true }),
      freshRoot({ empty: true }),
    ])

    const allPorts = servers.flatMap((srv) => [srv.port, Number(new URL(srv.controlUrl).port)])
    expect(new Set(allPorts).size).toBe(6)
    for (const p of allPorts) {
      expect(p).toBeGreaterThan(0)
    }

    const checks = await Promise.all(
      servers.map(async (srv, idx) => {
        const other = servers[(idx + 1) % servers.length]
        expect(srv.url).toBe(`http://127.0.0.1:${String(srv.port)}`)
        expect(srv.tokenUrl).toBe(`${srv.url}/auth/local?token=${srv.token}`)

        const authRes = await fetch(srv.tokenUrl, { redirect: "manual" })
        const okApi = await fetch(`${srv.url}/v1/library`, {
          headers: { Authorization: `Bearer ${srv.token}`, Origin: srv.url },
        })
        const wrongOrigin = await fetch(`${srv.url}/v1/library`, {
          headers: { Authorization: `Bearer ${srv.token}`, Origin: other.url },
        })
        const digest = await srv.control.digest()
        const gateway = await srv.control.gatewayRequests()

        return {
          authStatus: authRes.status,
          hasCookie: (authRes.headers.get("set-cookie") ?? "").includes("cs_local_token="),
          okApiStatus: okApi.status,
          wrongOriginStatus: wrongOrigin.status,
          digestHash: digest.hash,
          gatewayCount: gateway.count,
        }
      }),
    )

    for (const check of checks) {
      expect(check.authStatus).toBe(303)
      expect(check.hasCookie).toBe(true)
      expect(check.okApiStatus).toBe(200)
      expect(check.wrongOriginStatus).toBe(403)
      expect(check.digestHash.length).toBeGreaterThan(0)
      expect(check.gatewayCount).toBe(0)
    }

    await login(page, servers[0].tokenUrl)
    await expect(page).toHaveURL(`${servers[0].url}/`)
  })
})
