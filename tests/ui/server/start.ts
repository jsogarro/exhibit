import { type ChildProcess, spawn } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import BetterSqlite3 from "better-sqlite3"

import { prepareDataRoot } from "../../../core/adapters/catalog-sqlite/prepare"
import { createSqliteCatalogStore } from "../../../core/adapters/catalog-sqlite/store"
import { systemClock } from "../../../core/adapters/clock"
import { createNodeIdGen } from "../../../core/adapters/idgen"
import { ensureLocalToken } from "../../../core/application/local/token"
import { createFixtureConfigDir, type FixtureConfigHandle } from "../../helpers/fixture-config"
import type { SeedContext } from "../fixtures/base/seed"
import { NAMED_SHELL_SEEDS } from "../fixtures/shell/seed"
import { createControlClient, type ControlClient } from "./control"

export interface UiServerHandle {
  readonly url: string
  readonly port: number
  readonly controlUrl: string
  readonly token: string
  readonly tokenUrl: string
  readonly dataRoot: string
  readonly control: ControlClient
  readonly stop: () => Promise<void>
}

interface ReadyPayload {
  readonly ready?: boolean
  readonly url: string
  readonly port: number
  readonly controlUrl: string
  readonly token: string
  readonly tokenUrl: string
  readonly dataRoot: string
}

const SOURCE_CHECK_DIRS = ["app", "ui", "http", "core"]

function newestMtimeMs(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let newest = 0
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "schema.d.ts") continue
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full))
    else if (entry.isFile()) newest = Math.max(newest, statSync(full).mtimeMs)
  }
  return newest
}

export function assertFreshBuild(repoRoot = process.cwd()): void {
  const buildIdPath = path.join(repoRoot, ".next/BUILD_ID")
  if (!existsSync(buildIdPath)) throw new Error("Missing .next/BUILD_ID — run npm run build first")
  const buildTime = statSync(buildIdPath).mtimeMs
  for (const rel of SOURCE_CHECK_DIRS) {
    if (newestMtimeMs(path.join(repoRoot, rel)) > buildTime + 500) {
      throw new Error(`Stale build (.next/BUILD_ID is older than ${rel}/) — run npm run build first`)
    }
  }
}

export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close((err) => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

export function discoverFixtureRouteDirs(repoRoot = process.cwd()): string[] {
  const found: string[] = []
  for (const parent of [path.join(repoRoot, "tests/fixtures"), path.join(repoRoot, "tests/ui/fixtures/shell")]) {
    if (!existsSync(parent)) continue
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("routes-")) found.push(path.join(parent, entry.name))
    }
  }
  return found.toSorted()
}

export function createUiFixtureConfig(repoRoot = process.cwd()): FixtureConfigHandle {
  return createFixtureConfigDir({ fixtureDirs: discoverFixtureRouteDirs(repoRoot) })
}

function compareSeedNames(a: { readonly name: string }, b: { readonly name: string }): number {
  if (a.name === "base") return -1
  if (b.name === "base") return 1
  return a.name.localeCompare(b.name)
}

function discoverAreaSeedModules(repoRoot: string): readonly { readonly name: string; readonly file: string }[] {
  const fixturesDir = path.join(repoRoot, "tests/ui/fixtures")
  if (!existsSync(fixturesDir)) return []
  return readdirSync(fixturesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, file: path.join(fixturesDir, e.name, "seed.ts") }))
    .filter((e) => existsSync(e.file))
    .toSorted(compareSeedNames)
}

async function applyAreaSeeds(
  ctx: SeedContext,
  repoRoot: string,
  seeds?: readonly string[],
): Promise<void> {
  const allModules = discoverAreaSeedModules(repoRoot)
  if (!seeds) {
    for (const item of allModules) {
      const mod = (await import(pathToFileURL(item.file).href)) as { readonly seed: (c: SeedContext) => void }
      mod.seed(ctx)
    }
    return
  }
  const byName = new Map(allModules.map((m) => [m.name, m.file]))
  for (const seedName of seeds) {
    if (seedName in NAMED_SHELL_SEEDS) {
      NAMED_SHELL_SEEDS[seedName](ctx)
      continue
    }
    const file = byName.get(seedName)
    if (!file) throw new Error(`Unknown UI fixture seed "${seedName}"`)
    const mod = (await import(pathToFileURL(file).href)) as { readonly seed: (c: SeedContext) => void }
    mod.seed(ctx)
  }
}

export async function buildSeededRoot(
  repoRoot = process.cwd(),
  options: { readonly seeds?: readonly string[]; readonly empty?: boolean } = {},
): Promise<string> {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ui-root-"))
  await prepareDataRoot(rootDir, { migrationsDir: path.join(repoRoot, "migrations") })
  ensureLocalToken(rootDir)

  const idGen = createNodeIdGen(systemClock)
  const store = createSqliteCatalogStore({ dbPath: path.join(rootDir, "catalog.db"), clock: systemClock, idGen })
  const boot = await store.ensureLocalBootstrap({
    createIds: () => ({ userId: idGen.next("usr"), workspaceId: idGen.next("ws") }),
    nowIso: systemClock.now().toISOString(),
  })
  store.close()
  if (options.empty) return rootDir

  const db = new BetterSqlite3(path.join(rootDir, "catalog.db"))
  try {
    await applyAreaSeeds({ db, workspaceId: boot.workspaceId, userId: boot.userId, nowIso: systemClock.now().toISOString(), idGen }, repoRoot, options.seeds)
  } finally {
    db.close()
  }
  return rootDir
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolve) => { child.once("exit", () => { resolve() }) })
  child.kill("SIGTERM")
  const finished = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false) }, 5_000) }),
  ])
  if (!finished) {
    child.kill("SIGKILL")
    await exited
  }
}

function waitForReadyLine(child: ChildProcess, stderrChunks: readonly string[]): Promise<ReadyPayload> {
  return new Promise((resolve, reject) => {
    let buf = ""
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for UI test server:\n${stderrChunks.join("")}`))
    }, 30_000)
    child.once("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`UI test server exited early (${String(code)}):\n${stderrChunks.join("")}`))
    })
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8")
      const lines = buf.split(/\r?\n/)
      buf = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.trim().startsWith("{")) continue
        try {
          const parsed = JSON.parse(line) as ReadyPayload
          if (parsed.ready) {
            clearTimeout(timer)
            resolve(parsed)
            return
          }
        } catch {
          // Ignore non-JSON stdout lines
        }
      }
    })
  })
}

async function resolveDataRoot(
  repoRoot: string,
  options: { readonly templateRoot?: string; readonly seeds?: readonly string[]; readonly empty?: boolean },
): Promise<string> {
  if (options.empty || options.seeds) {
    return buildSeededRoot(repoRoot, { seeds: options.seeds, empty: options.empty })
  }
  if (options.templateRoot && existsSync(options.templateRoot)) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-ui-worker-"))
    cpSync(options.templateRoot, dir, { recursive: true })
    return dir
  }
  return buildSeededRoot(repoRoot)
}

export async function startUiServer(options: {
  readonly repoRoot?: string
  readonly templateRoot?: string
  readonly configDir?: string
  readonly seeds?: readonly string[]
  readonly empty?: boolean
  readonly env?: Readonly<Record<string, string>>
} = {}): Promise<UiServerHandle> {
  const repoRoot = options.repoRoot ?? process.cwd()
  assertFreshBuild(repoRoot)
  const dataRoot = await resolveDataRoot(repoRoot, options)
  const ownedConfig = options.configDir ? null : createUiFixtureConfig(repoRoot)
  const configDir = options.configDir ?? ownedConfig?.configDir ?? path.join(repoRoot, "config")
  const port = await findFreePort()
  const controlPort = await findFreePort()

  const stderrChunks: string[] = []
  const child = spawn(path.join(repoRoot, "node_modules/.bin/tsx"), [path.join(repoRoot, "tests/ui/server/runner.ts")], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...options.env,
      NODE_ENV: "production",
      PORT: String(port),
      CONTROL_PORT: String(controlPort),
      CS_BIND_HOST: "127.0.0.1",
      CS_DATA_ROOT: dataRoot,
      CS_CONFIG_DIR: configDir,
      EXHIBIT_UI_REPO_ROOT: repoRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stderr.on("data", (chunk: Buffer) => { stderrChunks.push(chunk.toString("utf8")) })

  const readyPayload = await waitForReadyLine(child, stderrChunks).catch((err: unknown) => {
    child.kill("SIGKILL")
    rmSync(dataRoot, { recursive: true, force: true })
    ownedConfig?.cleanup()
    throw err
  })

  return {
    ...readyPayload,
    control: createControlClient(readyPayload.controlUrl),
    async stop() {
      await stopChild(child)
      rmSync(dataRoot, { recursive: true, force: true })
      ownedConfig?.cleanup()
    },
  }
}
