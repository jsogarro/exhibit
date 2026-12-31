import { mkdtempSync, rmSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { spawnGuardedAsync } from "../../helpers/spawn"

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => { resolve(port) })
    })
  })
}

describe("built web child SIGTERM shutdown under start", () => {
  it("AC-23: under start, SIGTERM ends the built web child with exit 0", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "exhibit-e2e-shutdown-"))
    try {
      const port = await getFreePort()
      const cliBin = path.resolve(process.cwd(), "bin/chart-search")
      const child = spawnGuardedAsync(
        cliBin,
        ["start", "--role", "web", "--host", "127.0.0.1", "--port", String(port)],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            CS_DATA_ROOT: tmp,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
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
      let resolveReady!: () => void
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = resolve
      })
      child.stdout?.on("data", (c: Buffer) => {
        stdout += c.toString("utf8")
        if (stdout.includes("/auth/local?token=")) {
          resolveReady()
        }
      })
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8")
      })

      try {
        await Promise.race([
          readyPromise,
          exitPromise.then(({ code, signal }) => {
            throw new Error(
              `Supervisor exited before web ready (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
            )
          }),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new Error(`Web child did not become ready on port ${String(port)} within 25000 ms: ${stderr}`))
            }, 25_000)
          }),
        ])
        child.kill("SIGTERM")

        const { code: exitCode } = await Promise.race([
          exitPromise,
          new Promise<never>((_, reject) => {
            setTimeout(() => { reject(new Error(`Timed out waiting for exit: ${stderr}`)) }, 15_000)
          }),
        ])

        // Exit 0, NOT 143 (F06: NEXT_MANUAL_SIG_HANDLE=true)
        expect(exitCode, `stderr: ${stderr}`).toBe(0)
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL")
          await exitPromise.catch(() => null)
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
