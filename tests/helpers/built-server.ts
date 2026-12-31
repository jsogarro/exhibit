import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import os from "node:os"
import * as path from "node:path"

import { prepareDataRoot } from "../../core/adapters/catalog-sqlite/prepare"
import { ensureLocalToken } from "../../core/application/local/token"

export interface ProbeBuildHandle {
  readonly appDir: string
  readonly cleanup: () => void
}

export interface BuiltServerHandle {
  readonly url: string
  readonly port: number
  readonly dataRoot: string
  readonly token: string
  readonly child: ChildProcess
  readonly waitForExit: () => Promise<number | null>
  readonly stop: () => Promise<void>
}

const PROBE_COPY_ENTRIES = [
  "app",
  "core",
  "http",
  "migrations",
  "ui",
  "proxy.ts",
  "instrumentation.ts",
  "next.config.mjs",
  "tailwind.config.ts",
  "postcss.config.js",
  "package.json",
  "tsconfig.json",
]

const PROBE_PRUNE_APP_SUBDIRS = ["(gallery)", "mcp"]

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close((err) => {
        if (err) {
          reject(err)
        } else {
          resolve(port)
        }
      })
    })
  })
}

async function waitForHealthz(url: string, child: ChildProcess, stderrChunks: string[]): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next start exited early (${String(child.exitCode)}): ${stderrChunks.join("")}`)
    }
    try {
      const res = await fetch(`${url}/healthz`)
      if (res.status === 200) {
        return
      }
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${url}/healthz: ${stderrChunks.join("")}`)
}

const VOLATILE_NODE_MODULES_DIRS = new Set([".vitest-cache", ".vite", ".vite-temp", ".cache"])

export function cloneNodeModules(src: string, dest: string): void {
  const realSrc = realpathSync(src)
  const entries = readdirSync(realSrc).filter((name) => !VOLATILE_NODE_MODULES_DIRS.has(name))
  mkdirSync(dest, { recursive: true })
  if (entries.length === 0) {
    return
  }
  const entryPaths = entries.map((name) => path.join(realSrc, name))
  if (process.platform === "darwin" && spawnSync("cp", ["-cR", ...entryPaths, dest], { stdio: "ignore" }).status === 0) {
    return
  }
  if (process.platform === "linux" && spawnSync("cp", ["-a", "--reflink=auto", ...entryPaths, dest], { stdio: "ignore" }).status === 0) {
    return
  }
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const name of entries) {
    cpSync(path.join(realSrc, name), path.join(dest, name), {
      recursive: true,
      verbatimSymlinks: true,
    })
  }
}

function commonAncestorDir(a: string, b: string): string {
  const partsA = path.resolve(a).split(path.sep)
  const partsB = path.resolve(b).split(path.sep)
  const common: string[] = []
  const limit = Math.min(partsA.length, partsB.length)
  for (let i = 0; i < limit; i += 1) {
    if (partsA[i] !== partsB[i]) {
      break
    }
    common.push(partsA[i])
  }
  const joined = common.join(path.sep)
  return joined.length > 0 ? joined : path.parse(path.resolve(a)).root
}

export function linkNodeModulesForNextBuild(options: {
  readonly sourceNodeModules: string
  readonly appDir: string
  readonly ignoreTypeErrors?: boolean
}): void {
  const realNodeModules = realpathSync(options.sourceNodeModules)
  const realAppDir = realpathSync(options.appDir)
  const configPath = path.join(realAppDir, "next.config.mjs")
  const baseConfigPath = path.join(realAppDir, "next.config.base.mjs")
  renameSync(configPath, baseConfigPath)
  symlinkSync(realNodeModules, path.join(realAppDir, "node_modules"))

  // Turbopack rejects node_modules symlinks outside its workspace root; widening
  // turbopack.root to the common ancestor lets package resolution follow the link
  // while relative source imports stay confined to realAppDir.
  const turbopackRoot = commonAncestorDir(realAppDir, realNodeModules)
  const tsOverride = options.ignoreTypeErrors ? "typescript: { ignoreBuildErrors: true }, " : ""
  writeFileSync(
    configPath,
    `import base from "./next.config.base.mjs"\nexport default { ...base, ${tsOverride}turbopack: { ...base.turbopack, root: ${JSON.stringify(turbopackRoot)} } }\n`,
    "utf8",
  )
}

export function buildWithProbes(rootDir = process.cwd()): ProbeBuildHandle {
  const appDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "exhibit-probe-app-")))
  try {
    for (const entry of PROBE_COPY_ENTRIES) {
      const src = path.join(rootDir, entry)
      if (existsSync(src)) {
        cpSync(src, path.join(appDir, entry), { recursive: true })
      }
    }
    for (const subdir of PROBE_PRUNE_APP_SUBDIRS) {
      rmSync(path.join(appDir, "app", subdir), { recursive: true, force: true })
    }
    const probeSrc = path.join(rootDir, "tests/fixtures/http/probe-app")
    const probeDest = path.join(appDir, "app/probe-pages")
    mkdirSync(probeDest, { recursive: true })
    cpSync(probeSrc, probeDest, { recursive: true })

    // Type-checking is already enforced by npm run typecheck and npm run build;
    // skipping tsc here keeps the probe build focused on runtime boundary behavior.
    linkNodeModulesForNextBuild({
      sourceNodeModules: path.join(rootDir, "node_modules"),
      appDir,
      ignoreTypeErrors: true,
    })

    const nextBin = path.join(appDir, "node_modules/.bin/next")
    const res = spawnSync(nextBin, ["build"], {
      cwd: appDir,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
    })
    if (res.status !== 0) {
      throw new Error(`next build with probes failed:\n${res.stdout}\n${res.stderr}`)
    }

    return {
      appDir,
      cleanup: () => {
        rmSync(appDir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    rmSync(appDir, { recursive: true, force: true })
    throw err
  }
}

async function stopChild(child: ChildProcess, exitPromise: Promise<number | null>): Promise<void> {
  if (child.exitCode !== null) {
    return
  }
  child.kill("SIGTERM")
  const exited = await Promise.race([
    exitPromise.then(() => true),
    new Promise<boolean>((resolve) => {
      setTimeout(() => {
        resolve(false)
      }, 5_000)
    }),
  ])
  if (!exited) {
    child.kill("SIGKILL")
    await exitPromise
  }
}

export async function startBuiltServer(options: {
  readonly appDir: string
  readonly dataRoot?: string
  readonly port?: number
  readonly env?: Readonly<Record<string, string>>
}): Promise<BuiltServerHandle> {
  const port = options.port ?? (await findFreePort())
  const ownsDataRoot = !options.dataRoot
  const dataRoot = options.dataRoot ?? mkdtempSync(path.join(os.tmpdir(), "exhibit-e2e-data-"))

  await prepareDataRoot(dataRoot, { migrationsDir: path.join(options.appDir, "migrations") })
  const token = ensureLocalToken(dataRoot)

  const stderrChunks: string[] = []
  const child = spawn(path.join(options.appDir, "node_modules/.bin/next"), ["start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: options.appDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      CS_BIND_HOST: "127.0.0.1",
      CS_DATA_ROOT: dataRoot,
      NEXT_MANUAL_SIG_HANDLE: "true",
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stderr.on("data", (chunk: Buffer) => { stderrChunks.push(chunk.toString("utf8")) })
  const exitPromise = new Promise<number | null>((resolve) => { child.once("exit", resolve) })

  const url = `http://127.0.0.1:${String(port)}`
  try {
    await waitForHealthz(url, child, stderrChunks)
  } catch (err) {
    child.kill("SIGKILL")
    if (ownsDataRoot) rmSync(dataRoot, { recursive: true, force: true })
    throw err
  }

  return {
    url, port, dataRoot, token, child,
    waitForExit: () => exitPromise,
    async stop() {
      await stopChild(child, exitPromise)
      if (ownsDataRoot) rmSync(dataRoot, { recursive: true, force: true })
    },
  }
}
