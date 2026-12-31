import { existsSync, mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { systemClock } from "../../../core/adapters/clock"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { spawnGuardedAsync } from "../../helpers/spawn"
import { seedTrashRestoreCorpus } from "../../integration/documents/trash-restore-fixture"

const STARTUP_LIMIT_MS = 90_000
const SESSION_URL_LINE_RE = /(http:\/\/127\.0\.0\.1:\d+\/auth\/local\?token=[0-9a-f]+)\r?\n/
const SESSION_URL_GLOBAL_RE = /http:\/\/127\.0\.0\.1:\d+\/auth\/local\?token=[0-9a-f]+/g
const COOKIE_TOKEN_RE = /cs_local_token=[0-9a-f]+/g

function redactSensitive(text: string): string {
  return text
    .replace(SESSION_URL_GLOBAL_RE, "http://127.0.0.1:<port>/auth/local?token=[REDACTED]")
    .replace(COOKIE_TOKEN_RE, "cs_local_token=[REDACTED]")
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: () => string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message()))
    }, Math.max(0, timeoutMs))
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

function remainingMs(deadline: number, label: string): number {
  const left = deadline - Date.now()
  if (left <= 0) {
    throw new Error(`Startup exceeded ${String(STARTUP_LIMIT_MS)}ms before ${label}`)
  }
  return left
}

function fetchWithDeadline(url: string, deadline: number, init: RequestInit = {}): Promise<Response> {
  const ms = remainingMs(deadline, redactSensitive(url))
  return fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => {
        resolve(port)
      })
    })
  })
}

function verifyPortReleased(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once("error", reject)
    srv.listen(port, "127.0.0.1", () => {
      srv.close((err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  })
}

interface MergedSupervisor {
  readonly port: number
  readonly baseUrl: string
  readonly waitForTokenUrl: (timeoutMs: number) => Promise<string>
  readonly stopWithSigterm: (timeoutMs?: number) => Promise<number | null>
  readonly cleanup: () => Promise<void>
  readonly stderr: () => string
}

function startMergedSupervisor(dataRoot: string, port: number): MergedSupervisor {
  const cliBin = path.resolve(process.cwd(), "bin/chart-search")
  const env: NodeJS.ProcessEnv = { ...process.env, CS_DATA_ROOT: dataRoot }
  delete env.OPENROUTER_API_KEY
  const child = spawnGuardedAsync(
    cliBin,
    ["start", "--role", "all", "--host", "127.0.0.1", "--port", String(port)],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] },
  )

  let stdout = ""
  let stderr = ""
  const exitPromise = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code, signal) => {
        resolve({ code, signal })
      })
    },
  )
  let resolveTokenUrl!: (url: string) => void
  const tokenUrlPromise = new Promise<string>((resolve) => {
    resolveTokenUrl = resolve
  })

  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
    const match = SESSION_URL_LINE_RE.exec(stdout)
    if (match) resolveTokenUrl(match[1])
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })

  return {
    port,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    waitForTokenUrl: (timeoutMs: number) =>
      withTimeout(
        Promise.race([
          tokenUrlPromise,
          exitPromise.then(({ code, signal }) => {
            throw new Error(
              `Supervisor exited before printing token URL (code=${String(code)}, signal=${String(signal)}). stdout=${redactSensitive(stdout)} stderr=${redactSensitive(stderr)}`,
            )
          }),
        ]),
        timeoutMs,
        () => `No token URL printed. stdout=${redactSensitive(stdout)} stderr=${redactSensitive(stderr)}`,
      ),
    stopWithSigterm: async (timeoutMs = 20_000) => {
      child.kill("SIGTERM")
      const { code } = await withTimeout(
        exitPromise,
        timeoutMs,
        () => `Timed out waiting for supervisor exit: stderr=${redactSensitive(stderr)}`,
      )
      return code
    },
    cleanup: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
        await exitPromise.catch(() => null)
      }
    },
    stderr: () => redactSensitive(stderr),
  }
}

async function exchangeTokenForCookie(tokenUrl: string, deadline?: number): Promise<string> {
  const authRes = deadline
    ? await fetchWithDeadline(tokenUrl, deadline, { redirect: "manual" })
    : await fetch(tokenUrl, { redirect: "manual" })
  expect(authRes.status).toBe(303)
  expect(authRes.headers.get("location")).toBe("/")
  const setCookie = authRes.headers.get("set-cookie") ?? ""
  const hasHttpOnly = setCookie.split(";").some((part) => part.trim().toLowerCase() === "httponly")
  expect(hasHttpOnly, "Set-Cookie missing HttpOnly attribute").toBe(true)
  const cookiePair = setCookie.split(";")[0]?.trim() ?? ""
  const hasLocalToken = /^cs_local_token=[0-9a-f]+$/.test(cookiePair)
  expect(hasLocalToken, "Set-Cookie missing cs_local_token cookie").toBe(true)
  return cookiePair
}

async function pollKeywordSearch(params: {
  readonly baseUrl: string
  readonly cookie: string
  readonly deadline: number
  readonly query: string
}): Promise<readonly { readonly itemId: string; readonly itemVersionId: string; readonly documentVersionId: string }[]> {
  for (let i = 0; i < 60; i += 1) {
    const res = await fetchWithDeadline(
      `${params.baseUrl}/v1/search?q=${encodeURIComponent(params.query)}&mode=keyword`,
      params.deadline,
      { headers: { Cookie: params.cookie } },
    )
    if (res.status === 200) {
      const body = (await res.json()) as {
        readonly data: readonly { readonly itemId: string; readonly itemVersionId: string; readonly documentVersionId: string }[]
      }
      if (body.data.length > 0) return body.data
    }
    await new Promise((resolve) => { setTimeout(resolve, 150) })
  }
  return []
}

describe("merged start --role all", () => {
  it("AC-23: start --role all prints a token URL that logs in, /v1/me answers, and SIGTERM ends both children with exit 0 after an open job stream receives shutdown", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-merged-start-"))
    try {
      const port = await getFreePort()
      const sup = startMergedSupervisor(tmp, port)
      try {
        const tokenUrl = await sup.waitForTokenUrl(30_000)
        const cookiePair = await exchangeTokenForCookie(tokenUrl)

        const meRes = await fetch(`${sup.baseUrl}/v1/me`, {
          headers: { Cookie: cookiePair },
        })
        expect(meRes.status).toBe(200)
        const meBody = (await meRes.json()) as { readonly role: string; readonly via: string }
        expect(meBody.role).toBe("owner")
        expect(meBody.via).toBe("local")

        const idGen = createNodeIdGen(systemClock)
        const store = createSqliteCatalogStore({
          dbPath: path.join(tmp, "catalog.db"),
          clock: systemClock,
          idGen,
        })
        let jobId: string
        try {
          const boot = await store.ensureLocalBootstrap({
            createIds: () => ({ userId: idGen.next("usr"), workspaceId: idGen.next("ws") }),
            nowIso: systemClock.now().toISOString(),
          })
          const job = await store.unitOfWork(
            {
              workspaceId: boot.workspaceId,
              actor: { kind: "user", userId: boot.userId },
              requestId: "seed-merged-sse",
            },
            async (tx) =>
              (
                await tx.jobs.enqueue({
                  type: "test.long",
                  idempotencyKey: "merged-start-sse-1",
                  payloadJson: "{}",
                })
              ).job,
          )
          jobId = job.id
          await store.writer.write((db) => {
            db.prepare(
              "insert into job_event (workspace_id, job_id, seq, at, stage, detail_json) values (?, ?, 1, ?, 'job.queued', '{}')",
            ).run(boot.workspaceId, jobId, systemClock.now().toISOString())
          })
        } finally {
          store.close()
        }

        const received: string[] = []
        let sawInitial!: () => void
        const initialReady = new Promise<void>((resolve) => {
          sawInitial = resolve
        })

        const streamDone = new Promise<void>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: `/v1/jobs/${jobId}/events`,
              method: "GET",
              headers: {
                Host: `127.0.0.1:${String(port)}`,
                Cookie: cookiePair,
              },
            },
            (res) => {
              expect(res.statusCode).toBe(200)
              res.setEncoding("utf8")
              res.on("data", (chunk: string) => {
                received.push(chunk)
                if (received.join("").includes("event: job.queued")) sawInitial()
              })
              res.on("end", resolve)
              res.on("close", resolve)
            },
          )
          req.on("error", reject)
          req.end()
        })

        await initialReady
        const exitCode = await sup.stopWithSigterm(20_000)
        await streamDone

        expect(received.join("")).toContain("event: shutdown")
        expect(exitCode, `stderr: ${sup.stderr()}`).toBe(0)
      } finally {
        await sup.cleanup()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)

  it("empty-root startup reaches authenticated /v1/me, empty /v1/library and / within 90s, then SIGTERM exits 0 and releases the port", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-empty-root-"))
    try {
      const port = await getFreePort()
      const deadline = Date.now() + STARTUP_LIMIT_MS
      const sup = startMergedSupervisor(tmp, port)
      try {
        const tokenUrl = await sup.waitForTokenUrl(remainingMs(deadline, "token URL"))

        for (const unauthPath of ["/v1/me", "/v1/library", "/"]) {
          const res = await fetchWithDeadline(`${sup.baseUrl}${unauthPath}`, deadline, { redirect: "manual" })
          expect(res.status, `unauthenticated ${unauthPath}`).toBe(401)
        }

        const cookiePair = await exchangeTokenForCookie(tokenUrl, deadline)

        const meRes = await fetchWithDeadline(`${sup.baseUrl}/v1/me`, deadline, { headers: { Cookie: cookiePair } })
        expect(meRes.status).toBe(200)
        expect(await meRes.json()).toMatchObject({ role: "owner", via: "local" })

        const libRes = await fetchWithDeadline(`${sup.baseUrl}/v1/library`, deadline, { headers: { Cookie: cookiePair } })
        expect(libRes.status).toBe(200)
        expect(await libRes.json()).toEqual({ data: [] })

        const trashRes = await fetchWithDeadline(`${sup.baseUrl}/v1/library?trash=true`, deadline, { headers: { Cookie: cookiePair } })
        expect(trashRes.status).toBe(200)
        expect(await trashRes.json()).toEqual({ data: [] })

        const homeRes = await fetchWithDeadline(`${sup.baseUrl}/`, deadline, { headers: { Cookie: cookiePair } })
        expect(homeRes.status).toBe(200)
        expect(homeRes.headers.get("content-type") ?? "").toContain("text/html")
        const homeHtml = await homeRes.text()
        const mainStart = homeHtml.indexOf("<main")
        expect(mainStart).toBeGreaterThan(-1)
        const mainHtml = homeHtml.slice(mainStart)
        expect(mainHtml).toContain('data-testid="empty-library"')
        expect(mainHtml).toMatch(/<a[^>]*href="\/sources"[^>]*>Add PDFs<\/a>/)

        expect(Date.now()).toBeLessThan(deadline)
        expect(existsSync(path.join(tmp, "catalog.db"))).toBe(true)

        const exitCode = await sup.stopWithSigterm(20_000)
        expect(exitCode, `stderr: ${sup.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port)).resolves.toBeUndefined()
      } finally {
        await sup.cleanup()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 120_000)

  it("N4: restart within 90s preserves trashed and restored documents, version IDs, citations and crop bytes without re-ingestion", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-n4-restart-"))

    try {
      const { fixture } = await seedTrashRestoreCorpus(tmp, systemClock, { tokenWord: "N4RestartToken", closeContainer: true })
      const { docId, dvId, itmId, itvId, astId } = fixture
      const cropPath = `/v1/items/${itmId}/crop`
      const pagePath = `/v1/assets/${astId}`
      const pdfPath = `/v1/documents/${docId}/versions/${dvId}/pdf`

      let beforeVersions: unknown
      let beforeCitation: unknown
      let beforeCropBytes = Buffer.alloc(0)

      // Boot 1: verify /library HTML, capture baseline, trash document, verify uncached denials
      const port1 = await getFreePort()
      const deadline1 = Date.now() + STARTUP_LIMIT_MS
      const sup1 = startMergedSupervisor(tmp, port1)
      try {
        const cookie = await exchangeTokenForCookie(await sup1.waitForTokenUrl(remainingMs(deadline1, "boot 1 token URL")), deadline1)
        const uncached = { Cookie: cookie, "Cache-Control": "no-cache", Pragma: "no-cache" }

        const libPageRes = await fetchWithDeadline(`${sup1.baseUrl}/library`, deadline1, { headers: { Cookie: cookie } })
        expect(libPageRes.status).toBe(200)
        expect(libPageRes.headers.get("content-type") ?? "").toContain("text/html")

        beforeVersions = await (await fetchWithDeadline(`${sup1.baseUrl}/v1/documents/${docId}/versions`, deadline1, { headers: { Cookie: cookie } })).json()
        beforeCitation = await (await fetchWithDeadline(`${sup1.baseUrl}/v1/items/${itmId}/citation`, deadline1, { headers: { Cookie: cookie } })).json()
        beforeCropBytes = Buffer.from(await (await fetchWithDeadline(`${sup1.baseUrl}${cropPath}`, deadline1, { headers: uncached })).arrayBuffer())
        expect(Buffer.compare(beforeCropBytes, fixture.cropBytes)).toBe(0)

        const delRes = await fetchWithDeadline(`${sup1.baseUrl}/v1/documents/${docId}`, deadline1, { method: "DELETE", headers: { Cookie: cookie } })
        expect(delRes.status).toBe(202)
        expect(((await delRes.json()) as { readonly purgeJobId: string | null }).purgeJobId).toBeNull()

        for (const p of [cropPath, pagePath, pdfPath]) {
          const denied = await fetchWithDeadline(`${sup1.baseUrl}${p}`, deadline1, { headers: uncached })
          expect(denied.status, `boot1 trashed ${p}`).toBe(404)
          expect(denied.headers.get("content-type") ?? "").toContain("application/problem+json")
        }
        expect(Date.now()).toBeLessThan(deadline1)
        expect(await sup1.stopWithSigterm(20_000), `stderr: ${sup1.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port1)).resolves.toBeUndefined()
      } finally {
        await sup1.cleanup()
      }

      // Boot 2 (restart within 90s): verify trash persisted, restore without re-ingestion
      const port2 = await getFreePort()
      const deadline2 = Date.now() + STARTUP_LIMIT_MS
      const sup2 = startMergedSupervisor(tmp, port2)
      try {
        const cookie = await exchangeTokenForCookie(await sup2.waitForTokenUrl(remainingMs(deadline2, "boot 2 token URL")), deadline2)
        const uncached = { Cookie: cookie, "Cache-Control": "no-cache", Pragma: "no-cache" }

        expect(((await (await fetchWithDeadline(`${sup2.baseUrl}/v1/library`, deadline2, { headers: { Cookie: cookie } })).json()) as { data: unknown[] }).data).toEqual([])
        expect(((await (await fetchWithDeadline(`${sup2.baseUrl}/v1/library?trash=true`, deadline2, { headers: { Cookie: cookie } })).json()) as { data: { id: string }[] }).data.map((d) => d.id)).toEqual([docId])
        expect(((await (await fetchWithDeadline(`${sup2.baseUrl}/v1/search?q=N4RestartToken&mode=keyword`, deadline2, { headers: { Cookie: cookie } })).json()) as { data: unknown[] }).data).toEqual([])
        for (const p of [cropPath, pagePath, pdfPath]) {
          expect((await fetchWithDeadline(`${sup2.baseUrl}${p}`, deadline2, { headers: uncached })).status, `boot2 trashed ${p}`).toBe(404)
        }

        const restoreRes = await fetchWithDeadline(`${sup2.baseUrl}/v1/documents/${docId}:restore`, deadline2, { method: "POST", headers: { Cookie: cookie } })
        expect(restoreRes.status).toBe(200)
        const hits = await pollKeywordSearch({ baseUrl: sup2.baseUrl, cookie, deadline: deadline2, query: "N4RestartToken" })
        expect(hits.map((h) => ({ itemId: h.itemId, itemVersionId: h.itemVersionId, documentVersionId: h.documentVersionId }))).toEqual([
          { itemId: itmId, itemVersionId: itvId, documentVersionId: dvId },
        ])
        expect(await (await fetchWithDeadline(`${sup2.baseUrl}/v1/documents/${docId}/versions`, deadline2, { headers: { Cookie: cookie } })).json()).toEqual(beforeVersions)
        expect(await (await fetchWithDeadline(`${sup2.baseUrl}/v1/items/${itmId}/citation`, deadline2, { headers: { Cookie: cookie } })).json()).toEqual(beforeCitation)
        const restoredCrop = Buffer.from(await (await fetchWithDeadline(`${sup2.baseUrl}${cropPath}`, deadline2, { headers: uncached })).arrayBuffer())
        expect(Buffer.compare(restoredCrop, beforeCropBytes)).toBe(0)

        const jobs = ((await (await fetchWithDeadline(`${sup2.baseUrl}/v1/jobs?limit=100`, deadline2, { headers: { Cookie: cookie } })).json()) as { data: { type: string }[] }).data
        expect(jobs.some((j) => j.type.startsWith("ingest."))).toBe(false)
        expect(jobs.some((j) => j.type === "deletion.purge")).toBe(false)
        expect(Date.now()).toBeLessThan(deadline2)
        expect(await sup2.stopWithSigterm(20_000), `stderr: ${sup2.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port2)).resolves.toBeUndefined()
      } finally {
        await sup2.cleanup()
      }

      // Boot 3 (restart within 90s): verify restored state, search, versions, citations and crop bytes persisted
      const port3 = await getFreePort()
      const deadline3 = Date.now() + STARTUP_LIMIT_MS
      const sup3 = startMergedSupervisor(tmp, port3)
      try {
        const cookie = await exchangeTokenForCookie(await sup3.waitForTokenUrl(remainingMs(deadline3, "boot 3 token URL")), deadline3)
        const uncached = { Cookie: cookie, "Cache-Control": "no-cache", Pragma: "no-cache" }

        expect(((await (await fetchWithDeadline(`${sup3.baseUrl}/v1/library`, deadline3, { headers: { Cookie: cookie } })).json()) as { data: { id: string }[] }).data.map((d) => d.id)).toEqual([docId])
        expect(((await (await fetchWithDeadline(`${sup3.baseUrl}/v1/library?trash=true`, deadline3, { headers: { Cookie: cookie } })).json()) as { data: unknown[] }).data).toEqual([])
        const hits = await pollKeywordSearch({ baseUrl: sup3.baseUrl, cookie, deadline: deadline3, query: "N4RestartToken" })
        expect(hits.map((h) => h.itemVersionId)).toEqual([itvId])
        expect(await (await fetchWithDeadline(`${sup3.baseUrl}/v1/documents/${docId}/versions`, deadline3, { headers: { Cookie: cookie } })).json()).toEqual(beforeVersions)
        expect(await (await fetchWithDeadline(`${sup3.baseUrl}/v1/items/${itmId}/citation`, deadline3, { headers: { Cookie: cookie } })).json()).toEqual(beforeCitation)
        const cropAfterRestart = Buffer.from(await (await fetchWithDeadline(`${sup3.baseUrl}${cropPath}`, deadline3, { headers: uncached })).arrayBuffer())
        expect(Buffer.compare(cropAfterRestart, beforeCropBytes)).toBe(0)
        expect(Date.now()).toBeLessThan(deadline3)
        expect(await sup3.stopWithSigterm(20_000), `stderr: ${sup3.stderr()}`).toBe(0)
        await expect(verifyPortReleased(port3)).resolves.toBeUndefined()
      } finally {
        await sup3.cleanup()
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 240_000)
})
