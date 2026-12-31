import { spawn, type ChildProcess } from "node:child_process"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import type { AppConfig } from "../core/config/schema"
import { loadConfig, loadConfigOrExit } from "../core/config/load"
import {
  compose,
  createDataRootTools,
  prepareCorpusDataRoot,
  type WebStartHook,
} from "../core/compose"
import { openDataRoot } from "../core/application/dataroot"

export type StartRole = "web" | "worker" | "all"
export interface ChildSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
}
export interface StartSupervisorOptions {
  readonly dataRoot?: string
  readonly role: StartRole
  readonly host?: string
  readonly port?: number
  readonly webStartHooks?: readonly WebStartHook[]
  readonly spawnWeb?: (ctx: { readonly host: string; readonly port: number; readonly dataRoot: string }) => ChildSpawnSpec
  readonly spawnWorker?: (ctx: { readonly dataRoot: string }) => ChildSpawnSpec
  readonly waitForWebReady?: (url: string, child: ChildProcess, signal?: AbortSignal) => Promise<void>
  readonly shutdownGraceMs?: number
  readonly startupSignal?: AbortSignal
}
export interface StartSupervisorHandle {
  readonly role: StartRole
  readonly webUrl: string | null
  readonly children: { readonly web: ChildProcess | null; readonly worker: ChildProcess | null }
  readonly shutdown: (signal?: NodeJS.Signals) => Promise<number>
  readonly waitForExit: () => Promise<number>
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const logWarn = (msg: string): void => { console.warn(msg) }

export function spawnSupervisedChild(
  spec: ChildSpawnSpec,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ChildProcess {
  return spawn(spec.command, [...spec.args], {
    cwd: REPO_ROOT,
    env: { ...baseEnv, ...spec.env } as NodeJS.ProcessEnv,
    stdio: "inherit",
  })
}

async function probeWebHealth(url: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(`${url}/healthz`, signal ? { signal } : undefined)
    await res.text()
    return true
  } catch {
    return false
  }
}

async function defaultWaitForWebReady(url: string, child: ChildProcess, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (signal?.aborted) return
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Web child exited prematurely with code ${String(child.exitCode)}`)
    }
    if (await probeWebHealth(url, signal)) return
    if (signal?.aborted) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Web child did not become ready at ${url}`)
}

function defaultWebSpawnSpec(ctx: { readonly host: string; readonly port: number; readonly dataRoot: string }): ChildSpawnSpec {
  return {
    command: process.execPath,
    args: [path.join(REPO_ROOT, "cli", "internal-web.mjs"), "--host", ctx.host, "--port", String(ctx.port)],
    env: { CS_DATA_ROOT: ctx.dataRoot, EXHIBIT_SUPERVISED: "1", NEXT_MANUAL_SIG_HANDLE: "true" },
  }
}

function defaultWorkerSpawnSpec(ctx: { readonly dataRoot: string }): ChildSpawnSpec {
  return {
    command: process.execPath,
    args: [path.join(REPO_ROOT, "worker", "boot.mjs")],
    env: { CS_DATA_ROOT: ctx.dataRoot, EXHIBIT_SUPERVISED: "1" },
  }
}

function waitChildExit(
  child: ChildProcess,
  graceMs: number,
  allowBootstrapSignal?: NodeJS.Signals,
): Promise<number> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(resolveExitNumber(child.exitCode, child.signalCode, allowBootstrapSignal))
  }
  return new Promise<number>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }, graceMs)
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      resolve(resolveExitNumber(code, signal, allowBootstrapSignal))
    })
  })
}

async function prepareAndCollectHooks(config: AppConfig): Promise<readonly WebStartHook[]> {
  const rootTools = createDataRootTools()
  await openDataRoot(config.CS_DATA_ROOT, {
    catalogFiles: rootTools.catalogFiles,
    disk: rootTools.disk,
    mode: "prepare",
    prepare: (root) => prepareCorpusDataRoot(root),
    onWarn: logWarn,
  })
  const container = compose(config, { role: "worker" })
  container.services.deletion?.repairTombstones()
  const hooks = [...container.webStartHooks]
  try {
    const sqliteJobs = container.sqliteJobs
    if (sqliteJobs) {
      await openDataRoot(config.CS_DATA_ROOT, {
        catalogFiles: container.catalogFiles,
        disk: container.disk,
        mode: "prepare",
        prepare: (root) => prepareCorpusDataRoot(root),
        isJobActive: (jobId) => sqliteJobs.isJobActive(jobId),
        onWarn: logWarn,
      })
    }
  } finally {
    await container.close()
  }
  return hooks
}

function buildChildBaseEnv(dataRoot: string): Readonly<Record<string, string | undefined>> {
  return { ...process.env, CS_DATA_ROOT: dataRoot, EXHIBIT_SUPERVISED: "1" }
}

function spawnWebChild(
  options: StartSupervisorOptions,
  ctx: { readonly host: string; readonly port: number; readonly dataRoot: string },
): ChildProcess {
  const base = buildChildBaseEnv(ctx.dataRoot)
  return spawnSupervisedChild((options.spawnWeb ?? defaultWebSpawnSpec)(ctx), {
    ...base,
    NEXT_MANUAL_SIG_HANDLE: "true",
  })
}

function spawnWorkerChild(
  options: StartSupervisorOptions,
  dataRoot: string,
): ChildProcess {
  return spawnSupervisedChild(
    (options.spawnWorker ?? defaultWorkerSpawnSpec)({ dataRoot }),
    buildChildBaseEnv(dataRoot),
  )
}

function resolveExitNumber(
  code: number | null,
  signal: NodeJS.Signals | null,
  allowBootstrapSignal?: NodeJS.Signals,
): number {
  if (typeof code === "number") return code
  if (signal && allowBootstrapSignal && signal === allowBootstrapSignal) return 0
  return signal ? 1 : 0
}

export async function runStartSupervisor(options: StartSupervisorOptions): Promise<StartSupervisorHandle> {
  const envInput = options.dataRoot ? { ...process.env, CS_DATA_ROOT: options.dataRoot } : process.env
  const { config } = loadConfig(envInput)
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 3000
  const graceMs = options.shutdownGraceMs ?? 25_000
  const hooks = [...(await prepareAndCollectHooks(config)), ...(options.webStartHooks ?? [])]
  if (options.startupSignal?.aborted) {
    return {
      role: options.role,
      webUrl: null,
      children: { web: null, worker: null },
      shutdown: () => Promise.resolve(0),
      waitForExit: () => Promise.resolve(0),
    }
  }
  const wantsWeb = options.role === "web" || options.role === "all"
  const wantsWorker = options.role === "worker" || options.role === "all"
  const webUrl = wantsWeb ? `http://${host}:${String(port)}` : null
  const web = wantsWeb ? spawnWebChild(options, { host, port, dataRoot: config.CS_DATA_ROOT }) : null
  let worker: ChildProcess | null = null

  const state = { shuttingDown: false, webReady: false }
  let resolveExit!: (code: number) => void
  const exitPromise = new Promise<number>((resolve) => { resolveExit = resolve })

  const stopChildren = async (signal: NodeJS.Signals, forcedCode: number | null): Promise<number> => {
    if (state.shuttingDown) return exitPromise
    state.shuttingDown = true
    const entries: readonly { readonly child: ChildProcess; readonly allowBootstrapSignal?: NodeJS.Signals }[] = [
      ...(web ? [{ child: web, allowBootstrapSignal: state.webReady ? undefined : signal }] : []),
      ...(worker ? [{ child: worker, allowBootstrapSignal: signal }] : []),
    ]
    for (const { child } of entries) {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    }
    const codes = await Promise.all(
      entries.map(({ child, allowBootstrapSignal }) => waitChildExit(child, graceMs, allowBootstrapSignal)),
    )
    const finalCode = forcedCode ?? codes.find((c) => c !== 0) ?? 0
    resolveExit(finalCode)
    return finalCode
  }

  const onUnexpectedExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (state.shuttingDown) return
    if (options.role === "all") {
      void stopChildren("SIGTERM", typeof code === "number" && code !== 0 ? code : 1)
      return
    }
    state.shuttingDown = true
    resolveExit(resolveExitNumber(code, signal))
  }

  web?.on("exit", onUnexpectedExit)
  if (web && webUrl && !options.startupSignal?.aborted) {
    await (options.waitForWebReady ?? defaultWaitForWebReady)(webUrl, web, options.startupSignal)
    if (!options.startupSignal?.aborted) {
      state.webReady = true
    }
  }
  if (wantsWorker && !options.startupSignal?.aborted && !state.shuttingDown) {
    worker = spawnWorkerChild(options, config.CS_DATA_ROOT)
    worker.on("exit", onUnexpectedExit)
  }
  if (webUrl && state.webReady && !options.startupSignal?.aborted) {
    for (const hook of hooks) await hook({ url: webUrl })
  }
  return {
    role: options.role,
    webUrl,
    children: { web, worker },
    shutdown: (signal: NodeJS.Signals = "SIGTERM") => stopChildren(signal, null),
    waitForExit: () => exitPromise,
  }
}

function parseRole(val: string): StartRole {
  if (val === "web" || val === "worker" || val === "all") return val
  throw new Error(`Invalid --role value: ${val} (expected web|worker|all)`)
}

function parsePort(val: string): number {
  const n = Number(val)
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid --port value: ${val}`)
  return n
}

function parseStartArgs(args: readonly string[]) {
  let role: StartRole = "all", host = "127.0.0.1", port = 3000, internalWeb = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i], next = args[i + 1]
    if (arg === "--internal-web") internalWeb = true
    else if (arg === "--role" && next) { role = parseRole(next); i += 1 }
    else if (arg === "--host" && next) { host = next; i += 1 }
    else if (arg === "--port" && next) { port = parsePort(next); i += 1 }
  }
  return { role, host, port, internalWeb }
}

function handleInternalWebSignal(): void {
  if (process.env.NEXT_MANUAL_SIG_HANDLE !== "true") return
  if (process.listenerCount("SIGTERM") > 1) { setTimeout(() => { process.exit(0) }, 25_000).unref(); return }
  process.exit(0)
}

async function runInternalWebChild(host: string, port: number): Promise<void> {
  process.on("SIGTERM", handleInternalWebSignal)
  process.on("SIGINT", handleInternalWebSignal)
  const mod = createRequire(import.meta.url)("next/dist/cli/next-start.js") as {
    readonly nextStart: (opts: { readonly hostname: string; readonly port: number }, dir: string) => Promise<void>
  }
  await mod.nextStart({ hostname: host, port }, REPO_ROOT)
  await new Promise<void>(() => { /* keep child alive until signal */ })
}

export async function runStartCli(
  args: readonly string[],
  overrides: Omit<StartSupervisorOptions, "role" | "host" | "port" | "startupSignal"> = {},
): Promise<number> {
  const parsed = parseStartArgs(args)
  if (parsed.internalWeb) { await runInternalWebChild(parsed.host, parsed.port); return 0 }
  loadConfigOrExit()
  const abort = new AbortController()
  const sigState: { pending: NodeJS.Signals | null; sup: StartSupervisorHandle | null } = {
    pending: null,
    sup: null,
  }
  const onSignal = (sig: NodeJS.Signals): void => {
    if (sigState.sup) {
      void sigState.sup.shutdown(sig)
      return
    }
    sigState.pending ??= sig
    abort.abort()
  }
  process.on("SIGTERM", () => { onSignal("SIGTERM") })
  process.on("SIGINT", () => { onSignal("SIGINT") })
  sigState.sup = await runStartSupervisor({
    ...overrides,
    role: parsed.role,
    host: parsed.host,
    port: parsed.port,
    startupSignal: abort.signal,
  })
  if (sigState.pending) {
    return sigState.sup.shutdown(sigState.pending)
  }
  return sigState.sup.waitForExit()
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  runStartCli(process.argv.slice(2))
    .then((code) => { process.exit(code) })
    .catch((err: unknown) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
}
