import { spawn, type ChildProcessByStdio } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import type { Readable } from "node:stream"

import {
  SandboxError,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxLevel,
  type SandboxLimits,
  type SandboxRunner,
} from "../../application/ports/sandbox"

export type SandboxMode = "auto" | "full" | "limited"

export interface SandboxCapabilities {
  readonly prlimit: boolean
  readonly unshareNet: boolean
}

export interface PosixSandboxOptions {
  readonly mode?: SandboxMode
  readonly baseTmpDir?: string
  readonly pathOverride?: string
  readonly probeCapabilities?: () => Promise<SandboxCapabilities>
}

const DEFAULT_LIMITS: SandboxLimits = {
  timeoutMs: 120_000,
  maxBufferBytes: 64 * 1024 * 1024,
  cpuSeconds: 120,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  fileSizeBytes: 512 * 1024 * 1024,
  maxProcs: 64,
}
const DEFAULT_SAFE_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

export function buildScrubbedEnv(params: {
  readonly tempCwd: string
  readonly pathOverride?: string
  readonly extraEnv?: Readonly<Record<string, string>>
}): Record<string, string> {
  const safePath = params.pathOverride ?? process.env.PATH ?? DEFAULT_SAFE_PATH
  const lang = process.env.LANG ?? "C.UTF-8"
  const env: Record<string, string> = {
    PATH: safePath,
    LANG: lang,
    LC_ALL: "C",
    TMPDIR: params.tempCwd,
  }
  if (params.extraEnv) {
    Object.assign(env, params.extraEnv)
  }
  return env
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try { process.kill(pid, "SIGKILL") } catch { /* already exited */ }
  }
}

function runQuickCheck(bin: string, args: readonly string[], safePath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn(bin, [...args], {
      cwd: os.tmpdir(),
      env: { PATH: safePath, LANG: "C" } as unknown as NodeJS.ProcessEnv,
      stdio: "ignore",
      detached: true,
    })
    const timer = setTimeout(() => { killProcessGroup(child.pid); resolve(false) }, 3_000)
    child.on("error", () => { clearTimeout(timer); resolve(false) })
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0) })
  })
}

async function defaultProbeCapabilities(safePath: string): Promise<SandboxCapabilities> {
  if (process.platform !== "linux") return { prlimit: false, unshareNet: false }
  const [prlimit, unshareNet] = await Promise.all([
    runQuickCheck("prlimit", ["--version"], safePath),
    runQuickCheck("unshare", ["-n", "--", "true"], safePath),
  ])
  return { prlimit, unshareNet }
}

function buildInvocation(params: {
  readonly level: SandboxLevel
  readonly bin: string
  readonly args: readonly string[]
  readonly limits: SandboxLimits
}): { readonly cmd: string; readonly cmdArgs: readonly string[] } {
  const { level, bin, args, limits } = params
  if (level !== "full") return { cmd: bin, cmdArgs: args }
  const p: string[] = []
  if (limits.cpuSeconds !== undefined) p.push(`--cpu=${String(limits.cpuSeconds)}`)
  if (limits.memoryBytes !== undefined) p.push(`--as=${String(limits.memoryBytes)}`)
  if (limits.fileSizeBytes !== undefined) p.push(`--fsize=${String(limits.fileSizeBytes)}`)
  if (limits.maxProcs !== undefined) p.push(`--nproc=${String(limits.maxProcs)}`)
  return { cmd: "unshare", cmdArgs: ["-n", "--", "prlimit", ...p, "--", bin, ...args] }
}

interface SpawnOutcome {
  readonly stdout: Uint8Array
  readonly stderr: string
  readonly exitCode: number
}

function wireChildStreams(params: {
  readonly child: ChildProcessByStdio<null, Readable, Readable>
  readonly displayBin: string
  readonly limits: SandboxLimits
  readonly finish: (err: Error | null, outcome?: SpawnOutcome) => void
}): void {
  const { child, displayBin, limits, finish } = params
  const outChunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let outBytes = 0
  let errBytes = 0
  let aborted = false

  const timer = setTimeout(() => {
    aborted = true
    killProcessGroup(child.pid)
    finish(new SandboxError({ code: "sandbox_timeout", command: displayBin, message: `Sandboxed command "${displayBin}" timed out after ${String(limits.timeoutMs)} ms`, errnoCode: "ETIMEDOUT" }))
  }, limits.timeoutMs)

  child.stdout.on("data", (chunk: Buffer) => {
    outBytes += chunk.byteLength
    if (outBytes > limits.maxBufferBytes) {
      aborted = true
      clearTimeout(timer)
      killProcessGroup(child.pid)
      finish(new SandboxError({ code: "sandbox_output_limit", command: displayBin, message: `Sandboxed command "${displayBin}" exceeded output limit` }))
      return
    }
    outChunks.push(chunk)
  })
  child.stderr.on("data", (chunk: Buffer) => {
    errBytes += chunk.byteLength
    if (errBytes <= 1024 * 1024) errChunks.push(chunk)
  })
  child.on("error", (err: NodeJS.ErrnoException) => {
    clearTimeout(timer)
    const code = err.code === "ENOENT" ? "sandbox_binary_missing" : "sandbox_exec_failed"
    finish(new SandboxError({ code, command: displayBin, message: `Sandboxed command "${displayBin}" failed (${err.code ?? "error"})`, errnoCode: err.code }))
  })
  child.on("close", (code, signal) => {
    clearTimeout(timer)
    if (aborted) return
    const stderr = Buffer.concat(errChunks).toString("utf8")
    if (code === 0) {
      finish(null, { stdout: new Uint8Array(Buffer.concat(outChunks)), stderr, exitCode: 0 })
      return
    }
    const reason = code === null ? (signal ?? "signal") : String(code)
    finish(new SandboxError({ code: "sandbox_exec_failed", command: displayBin, message: `Sandboxed command "${displayBin}" exited with ${reason}`, stderr }))
  })
}

function spawnSandboxedProcess(params: {
  readonly cmd: string
  readonly cmdArgs: readonly string[]
  readonly displayBin: string
  readonly cwd: string
  readonly env: Record<string, string>
  readonly limits: SandboxLimits
}): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolve, reject) => {
    const child = spawn(params.cmd, [...params.cmdArgs], {
      cwd: params.cwd,
      env: params.env as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let settled = false
    const finish = (err: Error | null, outcome?: SpawnOutcome): void => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else if (outcome) resolve(outcome)
    }
    wireChildStreams({ child, displayBin: params.displayBin, limits: params.limits, finish })
  })
}

async function resolveSandboxLevel(options: PosixSandboxOptions, safePath: string): Promise<SandboxLevel> {
  if ((options.mode ?? "auto") === "limited") return "limited"
  const caps = options.probeCapabilities
    ? await options.probeCapabilities()
    : await defaultProbeCapabilities(safePath)
  return caps.prlimit && caps.unshareNet ? "full" : "limited"
}

export function createPosixSandboxRunner(options: PosixSandboxOptions = {}): SandboxRunner {
  const safePath = options.pathOverride ?? process.env.PATH ?? DEFAULT_SAFE_PATH
  let cachedLevel: SandboxLevel | null = null

  async function probe(): Promise<SandboxLevel> {
    cachedLevel ??= await resolveSandboxLevel(options, safePath)
    return cachedLevel
  }

  async function runRaw(bin: string, args: readonly string[], execOpts: SandboxExecOptions = {}): Promise<SandboxExecResult<Uint8Array>> {
    const level = await probe()
    const limits: SandboxLimits = { ...DEFAULT_LIMITS, ...execOpts.limits }
    const tempCwd = execOpts.cwd ?? mkdtempSync(path.join(options.baseTmpDir ?? os.tmpdir(), "exhibit-sbx-"))
    const ownsCwd = execOpts.cwd === undefined
    const env = buildScrubbedEnv({ tempCwd, pathOverride: options.pathOverride, extraEnv: execOpts.extraEnv })
    const inv = buildInvocation({ level, bin, args, limits })
    try {
      const outcome = await spawnSandboxedProcess({ cmd: inv.cmd, cmdArgs: inv.cmdArgs, displayBin: path.basename(bin) || bin, cwd: tempCwd, env, limits })
      return { stdout: outcome.stdout, stderr: outcome.stderr, exitCode: outcome.exitCode, sandboxLevel: level }
    } finally {
      if (ownsCwd) rmSync(tempCwd, { recursive: true, force: true })
    }
  }

  return {
    probe,
    async exec(bin, args, execOpts) {
      const raw = await runRaw(bin, args, execOpts)
      return { stdout: Buffer.from(raw.stdout).toString("utf8"), stderr: raw.stderr, exitCode: raw.exitCode, sandboxLevel: raw.sandboxLevel }
    },
    execBuffer: (bin, args, execOpts) => runRaw(bin, args, execOpts),
  }
}

const defaultRunner = createPosixSandboxRunner({ mode: "auto" })

export function sandboxedExec(
  bin: string,
  args: readonly string[],
  options?: SandboxExecOptions,
): Promise<SandboxExecResult> {
  return defaultRunner.exec(bin, args, options)
}
