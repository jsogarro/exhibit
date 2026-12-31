import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SETUP_NODE_URL = pathToFileURL(path.resolve(HERE, "../setup-node.ts")).href

export function buildGuardedEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): NodeJS.ProcessEnv {
  const existing = baseEnv.NODE_OPTIONS?.trim()
  const importFlag = `--import ${SETUP_NODE_URL}`
  let nodeOptions = importFlag
  if (existing) {
    nodeOptions = existing.includes(importFlag) ? existing : `${existing} ${importFlag}`
  }
  return {
    NODE_ENV: baseEnv.NODE_ENV ?? "test",
    ...baseEnv,
    NODE_OPTIONS: nodeOptions,
  } as NodeJS.ProcessEnv
}

export function spawnGuarded(
  command: string,
  args: readonly string[],
  options?: Omit<SpawnSyncOptionsWithStringEncoding, "encoding" | "env"> & {
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): SpawnSyncReturns<string> {
  return spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    env: buildGuardedEnv(options?.env ?? process.env),
  })
}

export function spawnGuardedAsync(
  command: string,
  args: readonly string[],
  options?: Omit<SpawnOptions, "env"> & {
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): ChildProcess {
  return spawn(command, args, {
    ...options,
    env: buildGuardedEnv(options?.env ?? process.env),
  })
}
