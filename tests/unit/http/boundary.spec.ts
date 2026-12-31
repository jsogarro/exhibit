import crypto from "node:crypto"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it, vi } from "vitest"

import {
  ensureLocalToken,
  LOCAL_TOKEN_COOKIE,
  verifyLocalToken,
} from "../../../core/application/local/token"
import {
  assertLoopbackBindHost,
  authenticateRequest,
  buildAuthCookieResponse,
} from "../../../http/boundary"
import { withBoundary } from "../../../http/with-boundary"
import { spawnGuarded } from "../../helpers/spawn"

const ROOT = process.cwd()
const PORT = "3000"
const VALID_TOKEN = "a".repeat(64)

const FAKE_PRINCIPAL = {
  kind: "user" as const,
  userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
  workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const,
  role: "owner" as const,
  via: "local" as const,
}

describe("http/boundary", () => {
  it("AC-144: a non-loopback bind exits non-zero naming the setting", () => {
    expect(() => { assertLoopbackBindHost("0.0.0.0") }).toThrow(/CS_BIND_HOST/)
    expect(() => { assertLoopbackBindHost("192.168.1.10") }).toThrow(/CS_BIND_HOST/)
    expect(() => { assertLoopbackBindHost("127.0.0.1") }).not.toThrow()
    expect(() => { assertLoopbackBindHost("localhost") }).not.toThrow()
    expect(() => { assertLoopbackBindHost("::1") }).not.toThrow()

    const res = spawnGuarded(path.join(ROOT, "bin/chart-search"), ["config", "print"], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        CS_BIND_HOST: "0.0.0.0",
      },
    })
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain("CS_BIND_HOST")
  })

  it("AC-144: a foreign Host is 403; a request without the token is 401", async () => {
    const handler = withBoundary(
      () => Promise.resolve(Response.json({ ok: true })),
      { port: PORT, getLocalToken: () => VALID_TOKEN, getLocalPrincipal: () => Promise.resolve(FAKE_PRINCIPAL) },
    )

    for (const badHost of ["evil.example:3000", "127.0.0.1:9999", "localhost.evil:3000"]) {
      const res = await handler(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: badHost, authorization: `Bearer ${VALID_TOKEN}` },
        }),
      )
      expect(res.status, `host ${badHost} must be 403`).toBe(403)
    }

    for (const goodHost of ["127.0.0.1:3000", "localhost:3000", "[::1]:3000"]) {
      const noToken = await handler(
        new Request("http://127.0.0.1:3000/v1/me", { headers: { host: goodHost } }),
      )
      expect(noToken.status, `${goodHost} without token must be 401`).toBe(401)

      const withToken = await handler(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: goodHost, authorization: `Bearer ${VALID_TOKEN}` },
        }),
      )
      expect(withToken.status, `${goodHost} with token must be 200`).toBe(200)
    }
  })

  it("AC-144: the token URL sets an HttpOnly SameSite=Strict cookie by a 303 to / and every response sends Referrer-Policy: no-referrer", () => {
    const res = buildAuthCookieResponse(
      new Request(`http://127.0.0.1:3000/auth/local?token=${VALID_TOKEN}`, {
        headers: { host: "127.0.0.1:3000" },
      }),
      { port: PORT, getLocalToken: () => VALID_TOKEN },
    )
    expect(res.status).toBe(303)
    expect(res.headers.get("location")).toBe("/")
    expect(res.headers.get("referrer-policy")).toBe("no-referrer")
    const setCookie = res.headers.get("set-cookie") ?? ""
    expect(setCookie).toContain(`${LOCAL_TOKEN_COOKIE}=${VALID_TOKEN}`)
    expect(setCookie).toContain("HttpOnly")
    expect(setCookie).toContain("SameSite=Strict")

    const badRes = buildAuthCookieResponse(
      new Request("http://127.0.0.1:3000/auth/local?token=wrong", {
        headers: { host: "127.0.0.1:3000" },
      }),
      { port: PORT, getLocalToken: () => VALID_TOKEN },
    )
    expect(badRes.status).toBe(401)
    expect(badRes.headers.get("referrer-policy")).toBe("no-referrer")
  })

  it("AC-144: cookie requests from another origin are refused", async () => {
    const handler = withBoundary(
      () => Promise.resolve(Response.json({ ok: true })),
      { port: PORT, getLocalToken: () => VALID_TOKEN, getLocalPrincipal: () => Promise.resolve(FAKE_PRINCIPAL) },
    )
    const cookieHeader = `${LOCAL_TOKEN_COOKIE}=${VALID_TOKEN}`

    // Origin from another port -> 403
    const otherPort = await handler(
      new Request("http://localhost:3000/v1/me", {
        method: "GET",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          origin: "http://localhost:4000",
          "sec-fetch-site": "same-origin",
        },
      }),
    )
    expect(otherPort.status).toBe(403)

    // Form POST without Origin and Sec-Fetch-Site: same-site -> 403
    const formSameSite = await handler(
      new Request("http://localhost:3000/v1/jobs/job_1/cancel", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-site",
        },
        body: "a=1",
      }),
    )
    expect(formSameSite.status).toBe(403)

    // Same POST with Sec-Fetch-Site: same-origin -> accepted
    const formSameOrigin = await handler(
      new Request("http://localhost:3000/v1/jobs/job_1/cancel", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
        },
        body: "a=1",
      }),
    )
    expect(formSameOrigin.status).toBe(200)

    // Bearer POST without Origin -> accepted
    const bearerPost = await handler(
      new Request("http://localhost:3000/v1/jobs/job_1/cancel", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          authorization: `Bearer ${VALID_TOKEN}`,
        },
      }),
    )
    expect(bearerPost.status).toBe(200)

    // Cookie GET same-site + Sec-Fetch-Dest: iframe -> 403
    const iframeGet = await handler(
      new Request("http://localhost:3000/v1/me", {
        method: "GET",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "iframe",
        },
      }),
    )
    expect(iframeGet.status).toBe(403)

    // Origin: null -> 403 (both cookie and bearer)
    const originNull = await handler(
      new Request("http://localhost:3000/v1/me", {
        method: "GET",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          origin: "null",
          "sec-fetch-site": "same-origin",
        },
      }),
    )
    expect(originNull.status).toBe(403)

    // Same-site top-level navigation GET -> accepted
    const topNavGet = await handler(
      new Request("http://localhost:3000/v1/me", {
        method: "GET",
        headers: {
          host: "localhost:3000",
          cookie: cookieHeader,
          "sec-fetch-site": "same-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      }),
    )
    expect(topNavGet.status).toBe(200)
  })

  it("AC-144: every response has frame-ancestors 'none', X-Frame-Options: DENY and no CORS headers", async () => {
    const handler = withBoundary(
      () => Promise.resolve(Response.json({ ok: true })),
      { port: PORT, getLocalToken: () => VALID_TOKEN, getLocalPrincipal: () => Promise.resolve(FAKE_PRINCIPAL) },
    )

    const responses = [
      await handler(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${VALID_TOKEN}` },
        }),
      ),
      await handler(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: "127.0.0.1:3000" },
        }),
      ),
      await handler(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: "evil.example:3000" },
        }),
      ),
    ]

    for (const res of responses) {
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
      expect(res.headers.get("x-frame-options")).toBe("DENY")
      expect(res.headers.get("referrer-policy")).toBe("no-referrer")
      expect(res.headers.get("x-content-type-options")).toBe("nosniff")
      for (const [k] of res.headers.entries()) {
        expect(k.toLowerCase().startsWith("access-control-")).toBe(false)
      }
    }
  })

  it("AC-144: the token file is mode 0600 under CS_DATA_ROOT/secrets, compared in constant time, absent from logs; requests act as the local user", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-token-"))
    try {
      const token = ensureLocalToken(dir)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      const tokenPath = path.join(dir, "secrets", "local-token")
      expect(statSync(tokenPath).mode & 0o777).toBe(0o600)
      expect(ensureLocalToken(dir)).toBe(token)

      const spy = vi.spyOn(crypto, "timingSafeEqual")
      expect(verifyLocalToken(token, token)).toBe(true)
      expect(verifyLocalToken(token, "b".repeat(64))).toBe(false)
      expect(verifyLocalToken(token, "short")).toBe(false)
      expect(spy).toHaveBeenCalledTimes(3)
      spy.mockRestore()

      const logs: string[] = []
      const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
        logs.push(args.map(String).join(" "))
      })
      const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
        logs.push(args.map(String).join(" "))
      })

      const auth = await authenticateRequest(
        new Request("http://127.0.0.1:3000/v1/me", {
          headers: { host: "127.0.0.1:3000", authorization: `Bearer ${token}` },
        }),
        {
          port: PORT,
          getLocalToken: () => token,
          getLocalPrincipal: () =>
            Promise.resolve({
              kind: "user",
              userId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
              workspaceId: "ws_01ARZ3NDEKTSV4RRFFQ69G5FAV",
              role: "owner",
              via: "local",
            }),
        },
      )

      logSpy.mockRestore()
      errSpy.mockRestore()

      expect(auth.ok).toBe(true)
      if (auth.ok) {
        expect(auth.principal.kind).toBe("user")
        expect(auth.principal.via).toBe("local")
        expect(auth.principal.role).toBe("owner")
      }
      expect(logs.join("\n")).not.toContain(token)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
