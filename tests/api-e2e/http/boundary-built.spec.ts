import http from "node:http"
import { readdirSync } from "node:fs"
import * as path from "node:path"

import { chromium } from "@playwright/test"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { LOCAL_TOKEN_COOKIE } from "../../../core/application/local/token"
import {
  buildWithProbes,
  startBuiltServer,
  type BuiltServerHandle,
  type ProbeBuildHandle,
} from "../../helpers/built-server"

function rawHttpGet(opts: {
  readonly port: number
  readonly reqPath: string
  readonly headers?: Readonly<Record<string, string>>
}): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.reqPath,
        method: "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("error", reject)
    req.end()
  })
}

function findStaticChunkUrl(appDir: string): string {
  const chunksDir = path.join(appDir, ".next", "static", "chunks")
  const files = readdirSync(chunksDir).filter((f) => f.endsWith(".js"))
  if (files.length === 0) {
    throw new Error(`No static JS chunks found in ${chunksDir}`)
  }
  return `/_next/static/chunks/${files[0]}`
}

describe("api-e2e/boundary-built", () => {
  let probeBuild: ProbeBuildHandle | undefined
  let server: BuiltServerHandle | undefined

  beforeAll(async () => {
    probeBuild = buildWithProbes()
    server = await startBuiltServer({ appDir: probeBuild.appDir })
  }, 120_000)

  afterAll(async () => {
    await server?.stop()
    probeBuild?.cleanup()
  })

  const active = () => {
    if (!probeBuild || !server) {
      throw new Error("Built server not started")
    }
    return { probeBuild, server }
  }

  it("AC-144: on the built server, /_next/static, /healthz, /auth/local and a page answer 403 to a foreign Host and carry the CSP, X-Frame-Options and Referrer-Policy", async () => {
    const { probeBuild: pb, server: srv } = active()
    const staticUrl = findStaticChunkUrl(pb.appDir)
    const paths = [staticUrl, "/healthz", `/auth/local?token=${srv.token}`, "/probe-pages/protected"]

    for (const p of paths) {
      const foreign = await rawHttpGet({
        port: srv.port,
        reqPath: p,
        headers: { Host: `evil.example:${String(srv.port)}` },
      })
      expect(foreign.status, `foreign Host on ${p} must be 403`).toBe(403)
      expect(foreign.headers["content-security-policy"]).toContain("default-src 'self'")
      expect(foreign.headers["content-security-policy"]).toContain("frame-ancestors 'none'")
      expect(foreign.headers["x-frame-options"]).toBe("DENY")
      expect(foreign.headers["referrer-policy"]).toBe("no-referrer")
      expect(foreign.headers["x-content-type-options"]).toBe("nosniff")
      for (const k of Object.keys(foreign.headers)) {
        expect(k.toLowerCase().startsWith("access-control-")).toBe(false)
      }
    }

    const okPage = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/protected",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        Cookie: `${LOCAL_TOKEN_COOKIE}=${srv.token}`,
      },
    })
    expect(okPage.status).toBe(200)
    const csp = String(okPage.headers["content-security-policy"] ?? "")
    expect(csp).toContain("default-src 'self'")
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+'/)
    expect(csp).toMatch(/style-src 'self' 'nonce-[^']+'/)
    expect(csp).toContain("style-src-attr 'unsafe-inline'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(okPage.headers["x-frame-options"]).toBe("DENY")
    expect(okPage.headers["referrer-policy"]).toBe("no-referrer")
  })

  it("AC-144: two page requests get distinct nonces, every script tag carries the response's nonce, and the page hydrates with zero CSP violations", async () => {
    const { server: srv } = active()
    const reqHeaders = {
      Host: `127.0.0.1:${String(srv.port)}`,
      Cookie: `${LOCAL_TOKEN_COOKIE}=${srv.token}`,
    }

    const r1 = await rawHttpGet({ port: srv.port, reqPath: "/probe-pages/hydrate", headers: reqHeaders })
    const r2 = await rawHttpGet({ port: srv.port, reqPath: "/probe-pages/hydrate", headers: reqHeaders })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)

    const nonce1 = /'nonce-([^']+)'/.exec(String(r1.headers["content-security-policy"] ?? ""))?.[1] ?? ""
    const nonce2 = /'nonce-([^']+)'/.exec(String(r2.headers["content-security-policy"] ?? ""))?.[1] ?? ""
    expect(nonce1.length).toBeGreaterThan(0)
    expect(nonce2.length).toBeGreaterThan(0)
    expect(nonce1).not.toBe(nonce2)

    const scriptTags1 = Array.from(r1.body.matchAll(/<script\b[^>]*>/g), (m) => m[0])
    expect(scriptTags1.length).toBeGreaterThan(0)
    for (const tag of scriptTags1) {
      expect(tag).toContain(`nonce="${nonce1}"`)
    }

    const browser = await chromium.launch({ headless: true })
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      const cspViolations: string[] = []
      page.on("console", (msg) => {
        if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })
      await page.addInitScript(() => {
        const win = window as unknown as { cspViolations: string[] }
        win.cspViolations = []
        document.addEventListener("securitypolicyviolation", (e) => {
          win.cspViolations.push(`${e.violatedDirective}: ${e.blockedURI}`)
        })
      })

      await page.goto(`${srv.url}/auth/local?token=${srv.token}`)
      cspViolations.length = 0
      await page.goto(`${srv.url}/probe-pages/hydrate`)

      const btn = page.getByRole("button", { name: /Hydrate counter/i })
      await btn.waitFor({ state: "visible" })
      await btn.click()
      await page.getByText("Clicks: 1").waitFor({ state: "visible" })

      const domViolations = await page.evaluate(
        () => (window as unknown as { cspViolations: string[] }).cspViolations,
      )
      expect(domViolations).toEqual([])
      expect(cspViolations).toEqual([])
    } finally {
      await browser.close()
    }
  }, 60_000)

  it("AC-144: a page and its RSC request without the token return 401 with the unauthorized body and no data", async () => {
    const { server: srv } = active()
    const ok = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/protected",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        Cookie: `${LOCAL_TOKEN_COOKIE}=${srv.token}`,
      },
    })
    expect(ok.status).toBe(200)
    expect(ok.body).toContain("PROTECTED_FIXTURE_SENTINEL_7f3a91")

    const unauthHtml = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/protected",
      headers: { Host: `127.0.0.1:${String(srv.port)}` },
    })
    expect(unauthHtml.status).toBe(401)
    expect(unauthHtml.body).toContain("401 Unauthorized")
    expect(unauthHtml.body).not.toContain("PROTECTED_FIXTURE_SENTINEL_7f3a91")

    const unauthRsc = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/protected?_rsc=",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        RSC: "1",
      },
    })
    expect(
      unauthRsc.status === 401 || unauthRsc.body.includes("NEXT_HTTP_ERROR_FALLBACK;401"),
      `RSC request without token must return 401 or Flight NEXT_HTTP_ERROR_FALLBACK;401 (got status=${String(unauthRsc.status)})`,
    ).toBe(true)
    expect(unauthRsc.body).not.toContain("PROTECTED_FIXTURE_SENTINEL_7f3a91")

    const foreignWs = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/foreign",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        Cookie: `${LOCAL_TOKEN_COOKIE}=${srv.token}`,
      },
    })
    expect(foreignWs.status).toBe(403)
    expect(foreignWs.body).toContain("403 Forbidden")
    expect(foreignWs.body).not.toContain("FOREIGN_FIXTURE_SENTINEL_9b1c22")
  })

  it("AC-144: built-server GET /v1/me with the bearer token returns the local user and default workspace", async () => {
    const { server: srv } = active()
    const res = await rawHttpGet({
      port: srv.port,
      reqPath: "/v1/me",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        Authorization: `Bearer ${srv.token}`,
      },
    })
    expect(res.status).toBe(200)
    const body = JSON.parse(res.body) as {
      readonly user: { readonly id: string; readonly displayName: string }
      readonly workspace: { readonly id: string; readonly slug: string }
      readonly role: string
      readonly via: string
      readonly capabilities: { readonly speech: { readonly stt: boolean; readonly tts: boolean } }
    }
    expect(body.user.id).toMatch(/^usr_/)
    expect(body.workspace.id).toMatch(/^ws_/)
    expect(body.workspace.slug).toBe("default")
    expect(body.role).toBe("owner")
    expect(body.via).toBe("local")
    expect(body.capabilities).toEqual({ speech: { stt: false, tts: false } })
  })

  it("AC-144: two route bundles share one container and one catalog connection", async () => {
    const { server: srv } = active()
    const authHeaders = {
      Host: `127.0.0.1:${String(srv.port)}`,
      Authorization: `Bearer ${srv.token}`,
    }
    const rMe = await rawHttpGet({ port: srv.port, reqPath: "/v1/me", headers: authHeaders })
    expect(rMe.status).toBe(200)

    const rHealth = await rawHttpGet({
      port: srv.port,
      reqPath: "/healthz",
      headers: { Host: `127.0.0.1:${String(srv.port)}` },
    })
    expect(rHealth.status).toBe(200)

    const rPage = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/protected",
      headers: {
        Host: `127.0.0.1:${String(srv.port)}`,
        Cookie: `${LOCAL_TOKEN_COOKIE}=${srv.token}`,
      },
    })
    expect(rPage.status).toBe(200)

    const rCount = await rawHttpGet({
      port: srv.port,
      reqPath: "/probe-pages/container-count",
      headers: { Host: `127.0.0.1:${String(srv.port)}` },
    })
    expect(rCount.status).toBe(200)
    expect((JSON.parse(rCount.body) as { count: number }).count).toBe(1)
  })
})
