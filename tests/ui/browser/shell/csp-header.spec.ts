import { LOCAL_TOKEN_COOKIE } from "../../../../core/application/local/token"
import { expect, test } from "../../harness/fixtures"

test.describe("Gallery page security headers", () => {
  test("shell: every gallery page response carries the boundary's CSP, X-Frame-Options and Referrer-Policy", async ({
    uiServer,
  }) => {
    const res = await fetch(`${uiServer.url}/settings/appearance`, {
      headers: {
        Cookie: `${LOCAL_TOKEN_COOKIE}=${uiServer.token}`,
      },
    })
    expect(res.status).toBe(200)
    const csp = res.headers.get("content-security-policy") ?? ""
    expect(csp).toContain("default-src 'self'")
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+'/)
    expect(csp).toMatch(/style-src 'self' 'nonce-[^']+'/)
    expect(csp).toContain("style-src-attr 'unsafe-inline'")
    expect(csp).toContain("font-src 'self'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(res.headers.get("x-frame-options")).toBe("DENY")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  })
})
