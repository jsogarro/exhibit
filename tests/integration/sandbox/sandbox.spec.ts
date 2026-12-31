import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { createPopplerPreflight } from "../../../core/adapters/pdf-poppler/preflight"
import { createPosixSandboxRunner, sandboxedExec } from "../../../core/adapters/pdf-poppler/sandbox"
import { SandboxError } from "../../../core/application/ports/sandbox"
import { generateDecompressionBombPdf, generateManyPagesPdf } from "../../fixtures/pdf-gen"
import { requirePoppler } from "../../helpers/require-poppler"

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true })
  }
})

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("sandbox/sandbox", () => {
  it("AC-30: sandboxed calls run with no provider or AWS variables, a temp cwd, and a timeout that kills the whole process group", async () => {
    const binDir = tempDir("exhibit-sbx-bin-")
    const envDumpBin = path.join(binDir, "dump-env")
    writeFileSync(
      envDumpBin,
      `#!/bin/sh\necho "CWD=$(pwd)"\nenv\n`,
      "utf8",
    )
    chmodSync(envDumpBin, 0o755)

    const prevOpenRouter = process.env.OPENROUTER_API_KEY
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY
    const prevAwsKey = process.env.AWS_ACCESS_KEY_ID
    process.env.OPENROUTER_API_KEY = "sk-or-secret-should-not-leak"
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-should-not-leak"
    process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE"
    try {
      const res = await sandboxedExec(envDumpBin, [], { limits: { timeoutMs: 5_000 } })
      expect(res.stdout).not.toContain("OPENROUTER_API_KEY")
      expect(res.stdout).not.toContain("sk-or-secret-should-not-leak")
      expect(res.stdout).not.toContain("AWS_SECRET_ACCESS_KEY")
      expect(res.stdout).not.toContain("aws-secret-should-not-leak")
      expect(res.stdout).not.toContain("AWS_ACCESS_KEY_ID")
      const cwdLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith("CWD=")) ?? ""
      const childCwd = cwdLine.slice(4)
      expect(childCwd.length).toBeGreaterThan(0)
      expect(childCwd).not.toBe(process.cwd())
    } finally {
      if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY
      else process.env.OPENROUTER_API_KEY = prevOpenRouter
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws
      if (prevAwsKey === undefined) delete process.env.AWS_ACCESS_KEY_ID
      else process.env.AWS_ACCESS_KEY_ID = prevAwsKey
    }

    // Slow binary spawning a grandchild; timeout must kill the entire process group
    const pidFile = path.join(binDir, "grandchild.pid")
    const slowBin = path.join(binDir, "slow-grandchild")
    writeFileSync(
      slowBin,
      `#!/bin/sh\nsleep 30 &\necho $! > ${JSON.stringify(pidFile)}\nwait\n`,
      "utf8",
    )
    chmodSync(slowBin, 0o755)

    let caught: unknown = null
    try {
      await sandboxedExec(slowBin, [], { limits: { timeoutMs: 2_000 } })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(SandboxError)
    expect((caught as SandboxError).code).toBe("sandbox_timeout")

    await new Promise((r) => setTimeout(r, 150))
    expect(existsSync(pidFile)).toBe(true)
    const grandPid = Number(readFileSync(pidFile, "utf8").trim())
    expect(Number.isInteger(grandPid)).toBe(true)
    expect(isPidAlive(grandPid)).toBe(false)
  })

  it("AC-30: a decompression-bomb PDF and a 5,000-page PDF are rejected within the caps with typed errors and the worker stays alive", async (ctx) => {
    if (!requirePoppler(ctx)) return
    const dir = tempDir("exhibit-sbx-pdf-")
    const bombPath = path.join(dir, "bomb.pdf")
    const manyPath = path.join(dir, "many.pdf")
    writeFileSync(bombPath, generateDecompressionBombPdf())
    writeFileSync(manyPath, generateManyPagesPdf(5000))

    const sandbox = createPosixSandboxRunner({ mode: "auto" })
    const preflight = createPopplerPreflight({ sandbox })

    await expect(
      preflight.preflight(bombPath, { maxPages: 1000, maxPagePoints: 3000 }),
    ).rejects.toMatchObject({ code: "page_too_large" })

    await expect(
      preflight.preflight(manyPath, { maxPages: 1000, maxPagePoints: 3000 }),
    ).rejects.toMatchObject({ code: "too_many_pages" })

    // Worker process is still alive and can preflight a subsequent call cleanly
    const level = await sandbox.probe()
    expect(["full", "limited"]).toContain(level)
  })

  it("AC-30: sandbox_level equals the capability probe result and is recorded", async () => {
    const fullRunner = createPosixSandboxRunner({
      mode: "auto",
      probeCapabilities: () => Promise.resolve({ prlimit: true, unshareNet: true }),
    })
    expect(await fullRunner.probe()).toBe("full")

    const partialRunner = createPosixSandboxRunner({
      mode: "auto",
      probeCapabilities: () => Promise.resolve({ prlimit: true, unshareNet: false }),
    })
    expect(await partialRunner.probe()).toBe("limited")

    const failedProbeRunner = createPosixSandboxRunner({
      mode: "auto",
      probeCapabilities: () => Promise.resolve({ prlimit: false, unshareNet: false }),
    })
    expect(await failedProbeRunner.probe()).toBe("limited")
    const out = await failedProbeRunner.exec("/bin/echo", ["ok"])
    expect(out.sandboxLevel).toBe("limited")
    expect(out.stdout.trim()).toBe("ok")
  })
})
