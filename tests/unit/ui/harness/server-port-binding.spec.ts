/* @vitest-environment node */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppContainer } from "../../../../core/compose"
import { buildAuthCookieResponse } from "../../../../http/boundary"
import {
  createControlClient,
  startControlServer,
  type ControlRuntime,
} from "../../../ui/server/control"
import {
  awaitAllStarts,
  closeHttpServer,
  createNextHttpServer,
  listenLoopback,
  parseListenPort,
  readReadyLine,
  type NextRequestHandler,
} from "../../../ui/server/listen"
import * as startMod from "../../../ui/server/start"
import { startUiServer } from "../../../ui/server/start"

function makeFakeRuntime(requestCount: number): ControlRuntime {
  let clockOffsetMs = 0
  const latched = new Set<string>()
  return {
    dbPath: ":memory:",
    container: {} as AppContainer,
    latchTask: (task) => {
      latched.add(task)
    },
    releaseTask: (task) => {
      latched.delete(task)
    },
    clearLatches: () => {
      latched.clear()
    },
    advanceClockMs: (ms: number) => {
      clockOffsetMs += ms
      return new Date(1_700_000_000_000 + clockOffsetMs).toISOString()
    },
    resetClock: () => {
      clockOffsetMs = 0
    },
    getGatewayRequests: () => ({
      count: requestCount,
      tasks: Array.from({ length: requestCount }, (_, i) => `task.${String(i + 1)}`),
    }),
    trackedStreams: new Set(),
  }
}

function buildMinimalChildStub(): string {
  return [
    `#!${process.execPath}`,
    'const http = require("node:http");',
    'if (process.env.FAKE_RUNNER_FAIL === "1") { process.stderr.write("simulated runner failure\\n"); process.exit(1); }',
    'if (process.env.FAKE_RUNNER_INVALID === "1") {',
    '  const tok = process.env.FAKE_SENTINEL || "sentinel";',
    '  process.stdout.write(JSON.stringify({ ready: true, url: "http://127.0.0.1:0", port: 0, controlUrl: "http://127.0.0.1:0", token: tok, tokenUrl: "http://127.0.0.1:0/auth/local?token=" + tok, dataRoot: "" }) + "\\n");',
    "  setTimeout(() => process.exit(0), 500);",
    "  return;",
    "}",
    'if (process.env.PORT !== "0" || process.env.CONTROL_PORT !== "0" || process.env.CS_BIND_HOST !== "127.0.0.1") {',
    '  process.stderr.write("unexpected env PORT=" + process.env.PORT + " CONTROL_PORT=" + process.env.CONTROL_PORT + "\\n");',
    "  process.exit(2);",
    "}",
    'const token = "stub-token-" + String(process.pid);',
    "let appPort = 0;",
    "const appSrv = http.createServer((_req, res) => {",
    '  res.writeHead(200, { "Content-Type": "application/json" });',
    "  res.end(JSON.stringify({ port: appPort, token }));",
    "});",
    "const ctrlSrv = http.createServer((_req, res) => {",
    '  res.writeHead(200, { "Content-Type": "application/json" });',
    '  res.end(JSON.stringify({ count: 0, tasks: [] }));',
    "});",
    'const stop = () => { ctrlSrv.closeAllConnections(); appSrv.closeAllConnections(); ctrlSrv.close(() => appSrv.close(() => process.exit(0))); };',
    'process.once("SIGTERM", stop); process.once("SIGINT", stop);',
    'appSrv.listen(0, "127.0.0.1", () => {',
    "  appPort = appSrv.address().port;",
    '  ctrlSrv.listen(0, "127.0.0.1", () => {',
    "    const ctrlPort = ctrlSrv.address().port;",
    '    const url = "http://127.0.0.1:" + String(appPort);',
    '    process.stdout.write(JSON.stringify({ ready: true, url, port: appPort, controlUrl: "http://127.0.0.1:" + String(ctrlPort), token, tokenUrl: url + "/auth/local?token=" + token, dataRoot: process.env.CS_DATA_ROOT || "" }) + "\\n");',
    "  });",
    "});",
    "",
  ].join("\n")
}

function createFakeRepoFixture(): {
  readonly repoRoot: string
  readonly templateRoot: string
  readonly configDir: string
  readonly tsxBin: string
  readonly cleanup: () => void
} {
  const base = mkdtempSync(path.join(os.tmpdir(), "exhibit-port-race-"))
  const repoRoot = path.join(base, "repo")
  const templateRoot = path.join(base, "template-root")
  const configDir = path.join(base, "config")
  mkdirSync(path.join(repoRoot, ".next"), { recursive: true })
  mkdirSync(path.join(repoRoot, "node_modules/.bin"), { recursive: true })
  mkdirSync(path.join(repoRoot, "tests/ui/server"), { recursive: true })
  mkdirSync(templateRoot, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(repoRoot, ".next/BUILD_ID"), "fake-build-id\n", "utf8")
  writeFileSync(path.join(repoRoot, "tests/ui/server/runner.ts"), "", "utf8")
  const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx")
  writeFileSync(tsxBin, buildMinimalChildStub(), "utf8")
  chmodSync(tsxBin, 0o755)
  return {
    repoRoot,
    templateRoot,
    configDir,
    tsxBin,
    cleanup: () => {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

async function openOccupiedLoopback(): Promise<{ readonly server: http.Server; readonly port: number }> {
  const server = http.createServer()
  const port = await listenLoopback(server, 0, "occupied fixture")
  return { server, port }
}

function readServerPort(server: http.Server): number {
  const addr = server.address()
  return typeof addr === "object" && addr ? addr.port : 0
}

function uninitializedDeferred(): never {
  throw new Error("Deferred executor did not run")
}

function createDeferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolveFn: (value: T) => void = uninitializedDeferred
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

function flushMicrotasks(turns: number): Promise<void> {
  if (turns <= 0) return Promise.resolve()
  return Promise.resolve().then(() => flushMicrotasks(turns - 1))
}

describe("UI test server ephemeral port binding", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("binds concurrent control servers directly on 127.0.0.1:0 with unique reachable endpoints and idempotent close", async () => {
    const controls = await Promise.all([
      startControlServer(0, makeFakeRuntime(1)),
      startControlServer(0, makeFakeRuntime(2)),
      startControlServer(0, makeFakeRuntime(3)),
    ])
    try {
      const boundPorts = controls.map((c) => readServerPort(c.server))
      expect(new Set(boundPorts).size).toBe(3)
      for (let i = 0; i < controls.length; i += 1) {
        const boundPort = boundPorts[i]
        expect(boundPort).toBeGreaterThan(0)
        expect(controls[i].port).toBe(boundPort)
        expect(controls[i].url).toBe(`http://127.0.0.1:${String(boundPort)}`)
        expect(controls[i].server.listening).toBe(true)
      }

      const responses = await Promise.all(
        controls.map((c) => createControlClient(c.url).gatewayRequests()),
      )
      expect(responses.map((r) => r.count)).toEqual([1, 2, 3])
    } finally {
      await Promise.all(controls.map((c) => c.close()))
    }
    for (const c of controls) {
      expect(c.server.listening).toBe(false)
      await expect(c.close()).resolves.toBeUndefined()
    }
  })

  it("rejects with EADDRINUSE when startControlServer is given an already-occupied loopback port", async () => {
    const occupied = await openOccupiedLoopback()
    try {
      await expect(startControlServer(occupied.port, makeFakeRuntime(0))).rejects.toThrow(/EADDRINUSE/)
    } finally {
      await closeHttpServer(occupied.server)
    }
  })

  it("holds Next HTTP socket open on port 0, serves 503 until prepared, aligns process.env.PORT with boundary auth, and validates ready lines", async () => {
    expect(parseListenPort(undefined, "PORT")).toBe(0)
    expect(parseListenPort("", "PORT")).toBe(0)
    expect(parseListenPort("0", "PORT")).toBe(0)
    expect(parseListenPort("8080", "PORT")).toBe(8080)
    expect(() => parseListenPort("not-a-port", "PORT")).toThrow(/Invalid PORT/)
    expect(() => parseListenPort("70000", "PORT")).toThrow(/Invalid PORT/)

    expect(readReadyLine("plain log")).toEqual({ kind: "ignore" })
    expect(readReadyLine("{not-json")).toEqual({ kind: "ignore" })
    expect(readReadyLine(JSON.stringify({ ready: false }))).toEqual({ kind: "ignore" })
    expect(
      readReadyLine(
        JSON.stringify({
          ready: true,
          url: "http://127.0.0.1:0",
          port: 0,
          controlUrl: "http://127.0.0.1:0",
          token: "tok",
          tokenUrl: "http://127.0.0.1:0/auth/local?token=tok",
          dataRoot: "/tmp/x",
        }),
      ),
    ).toEqual({ kind: "invalid" })

    const prevPort = process.env.PORT
    let handler: NextRequestHandler | null = null
    const server = createNextHttpServer(new Set(), () => handler)
    try {
      const boundPort = await listenLoopback(server, 0, "Next HTTP server")
      expect(boundPort).toBeGreaterThan(0)
      process.env.PORT = String(boundPort)

      const startingRes = await fetch(`http://127.0.0.1:${String(boundPort)}/healthz`)
      expect(startingRes.status).toBe(503)

      const localToken = "boundary-check-token"
      handler = (req, res) => {
        const host = req.headers.host ?? `127.0.0.1:${String(boundPort)}`
        const webReq = new Request(`http://${host}${req.url ?? "/"}`, {
          method: req.method,
          headers: { host },
        })
        const out = buildAuthCookieResponse(webReq, { getLocalToken: () => localToken })
        res.writeHead(out.status, Object.fromEntries(out.headers.entries()))
        res.end()
        return Promise.resolve()
      }

      const okAuth = await fetch(
        `http://127.0.0.1:${String(boundPort)}/auth/local?token=${localToken}`,
        { redirect: "manual" },
      )
      expect(okAuth.status).toBe(303)
      expect(okAuth.headers.get("set-cookie")).toContain(`cs_local_token=${localToken}`)

      const wrongHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: boundPort,
            path: `/auth/local?token=${localToken}`,
            headers: { Host: "127.0.0.1:1" },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.once("error", reject)
        req.end()
      })
      expect(wrongHostStatus).toBe(403)
    } finally {
      await closeHttpServer(server)
      if (prevPort === undefined) delete process.env.PORT
      else process.env.PORT = prevPort
    }
  })

  it("startUiServer eliminates probe sockets and findFreePort, overrides occupied ambient ports with 0, starts concurrent unique servers, and cleans up", async () => {
    expect("findFreePort" in startMod).toBe(false)

    const fixture = createFakeRepoFixture()
    const occupiedApp = await openOccupiedLoopback()
    const occupiedCtrl = await openOccupiedLoopback()
    const prevPort = process.env.PORT
    const prevControlPort = process.env.CONTROL_PORT
    process.env.PORT = String(occupiedApp.port)
    process.env.CONTROL_PORT = String(occupiedCtrl.port)
    const probeSpy = vi.spyOn(net, "createServer")
    const handles: startMod.UiServerHandle[] = []

    const startTracked = async (): Promise<startMod.UiServerHandle> => {
      const handle = await startUiServer({
        repoRoot: fixture.repoRoot,
        templateRoot: fixture.templateRoot,
        configDir: fixture.configDir,
      })
      handles.push(handle)
      return handle
    }

    try {
      const started = await awaitAllStarts([startTracked(), startTracked(), startTracked()])
      expect(probeSpy).not.toHaveBeenCalled()

      const allPorts = started.flatMap((h) => [h.port, Number(new URL(h.controlUrl).port)])
      expect(new Set(allPorts).size).toBe(6)
      for (const p of allPorts) {
        expect(p).toBeGreaterThan(0)
        expect(p).not.toBe(occupiedApp.port)
        expect(p).not.toBe(occupiedCtrl.port)
      }

      const probes = await Promise.all(
        started.map(async (h) => {
          const appRes = await fetch(h.url)
          const gw = await h.control.gatewayRequests()
          return {
            appStatus: appRes.status,
            gwCount: gw.count,
            body: (await appRes.json()) as { readonly port: number; readonly token: string },
          }
        }),
      )
      for (let i = 0; i < started.length; i += 1) {
        expect(probes[i].appStatus).toBe(200)
        expect(probes[i].gwCount).toBe(0)
        expect(probes[i].body.port).toBe(started[i].port)
        expect(probes[i].body.token).toBe(started[i].token)
      }

      const dataRoots = started.map((h) => h.dataRoot)
      await Promise.all(handles.splice(0).map((h) => h.stop()))
      for (const root of dataRoots) {
        expect(existsSync(root)).toBe(false)
      }

      await expect(
        startUiServer({
          repoRoot: fixture.repoRoot,
          templateRoot: fixture.templateRoot,
          configDir: fixture.configDir,
          env: { FAKE_RUNNER_FAIL: "1" },
        }),
      ).rejects.toThrow(/simulated runner failure/)
    } finally {
      await Promise.all(handles.map((h) => h.stop()))
      await Promise.all([closeHttpServer(occupiedApp.server), closeHttpServer(occupiedCtrl.server)])
      if (prevPort === undefined) delete process.env.PORT
      else process.env.PORT = prevPort
      if (prevControlPort === undefined) delete process.env.CONTROL_PORT
      else process.env.CONTROL_PORT = prevControlPort
      fixture.cleanup()
    }
  })

  it("redacts invalid ready payloads without echoing tokens and settles promptly when child spawn fails", async () => {
    const fixture = createFakeRepoFixture()
    const sentinel = "do-not-echo-this-token"
    try {
      const invalidErr = await startUiServer({
        repoRoot: fixture.repoRoot,
        templateRoot: fixture.templateRoot,
        configDir: fixture.configDir,
        env: { FAKE_RUNNER_INVALID: "1", FAKE_SENTINEL: sentinel },
      }).then(
        () => new Error("expected invalid ready payload to reject"),
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      )
      expect(invalidErr.message).toMatch(/invalid ready payload/i)
      expect(invalidErr.message).not.toContain(sentinel)
      expect(invalidErr.message).not.toContain("tokenUrl")

      rmSync(fixture.tsxBin, { force: true })
      const spawnOutcome = await Promise.race([
        startUiServer({
          repoRoot: fixture.repoRoot,
          templateRoot: fixture.templateRoot,
          configDir: fixture.configDir,
        }).then(
          () => "UNEXPECTED_RESOLVE",
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        ),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("TIMED_OUT_IN_STOP_CHILD")
          }, 1_500)
        }),
      ])
      expect(spawnOutcome).not.toBe("TIMED_OUT_IN_STOP_CHILD")
      expect(spawnOutcome).toMatch(/spawn failed/i)
    } finally {
      fixture.cleanup()
    }
  })

  it("awaitAllStarts waits for late successes after an early rejection so teardown stops every handle once and preserves error identity and success order", async () => {
    interface StopHandle {
      readonly id: string
      readonly stop: () => Promise<void>
    }
    const stopCounts = new Map<string, number>()
    const makeHandle = (id: string): StopHandle => ({
      id,
      stop: () => {
        stopCounts.set(id, (stopCounts.get(id) ?? 0) + 1)
        return Promise.resolve()
      },
    })

    const late = createDeferred<StopHandle>()
    const earlyErr = new Error("early sibling startup failed")
    const registered: StopHandle[] = []

    const registerStart = async (start: Promise<StopHandle>): Promise<StopHandle> => {
      const handle = await start
      registered.push(handle)
      return handle
    }

    let teardownDone = false
    const stopAllRegistered = async (): Promise<void> => {
      await Promise.all(registered.map((h) => h.stop()))
      teardownDone = true
    }
    const runLifecycle = async (): Promise<void> => {
      try {
        await awaitAllStarts([
          registerStart(Promise.resolve(makeHandle("early"))),
          registerStart(Promise.reject(earlyErr)),
          registerStart(late.promise),
        ])
      } finally {
        await stopAllRegistered()
      }
    }
    const lifecycle = runLifecycle().then(
      () => new Error("expected awaitAllStarts to reject"),
      (err: unknown) => err,
    )

    await flushMicrotasks(6)
    expect(teardownDone).toBe(false)

    late.resolve(makeHandle("late"))
    const caught = await lifecycle

    expect(teardownDone).toBe(true)
    expect(caught).toBe(earlyErr)
    expect(registered.map((h) => h.id)).toEqual(["early", "late"])
    expect(stopCounts.get("early")).toBe(1)
    expect(stopCounts.get("late")).toBe(1)

    const first = createDeferred<string>()
    const orderedPromise = awaitAllStarts([first.promise, Promise.resolve("second"), Promise.resolve("third")])
    first.resolve("first")
    expect(await orderedPromise).toEqual(["first", "second", "third"])
  })
})
