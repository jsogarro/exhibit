import { readFileSync } from "node:fs"

import { CONFIG_KEYS, ConfigSchema, type AppConfig, type ConfigKey } from "./schema"

export type ConfigSource = "env" | "env file var" | "default"

export interface LoadedConfig {
  readonly config: AppConfig
  readonly sources: Readonly<Record<ConfigKey, ConfigSource>>
}

export interface LoadConfigOptions {
  readonly onWarn?: (message: string) => void
}

export class ConfigError extends Error {
  readonly issues: readonly { readonly key: string; readonly reason: string }[]

  constructor(issues: readonly { readonly key: string; readonly reason: string }[]) {
    const lines = issues.map((issue) => `  - ${issue.key}: ${issue.reason}`)
    super(`Invalid configuration:\n${lines.join("\n")}`)
    this.name = "ConfigError"
    this.issues = issues
  }
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i += 1) {
    dp[i][0] = i
  }
  for (let j = 0; j <= n; j += 1) {
    dp[0][j] = j
  }
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}

function closestConfigKey(unknownKey: string): ConfigKey | null {
  let best: ConfigKey | null = null
  let bestDist = Infinity
  for (const key of CONFIG_KEYS) {
    const dist = levenshtein(unknownKey, key)
    if (dist < bestDist) {
      bestDist = dist
      best = key
    }
  }
  return best !== null && bestDist <= Math.max(3, Math.floor(unknownKey.length / 2)) ? best : null
}

function warnUnknownCsVars(
  env: Readonly<Record<string, string | undefined>>,
  onWarn: (message: string) => void,
): void {
  const known = new Set<string>(CONFIG_KEYS)
  for (const key of CONFIG_KEYS) {
    known.add(`${key}_FILE`)
  }
  for (const envKey of Object.keys(env).toSorted()) {
    if (!envKey.startsWith("CS_") || known.has(envKey)) {
      continue
    }
    const suggestion = closestConfigKey(envKey)
    const hint = suggestion ? ` (did you mean ${suggestion}?)` : ""
    onWarn(`Unknown configuration variable ${envKey}${hint}`)
  }
}

function resolveKeyFromEnv(
  key: ConfigKey,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly value?: string
  readonly source: ConfigSource
  readonly issue?: { readonly key: string; readonly reason: string }
} {
  const fileVar = `${key}_FILE`
  const filePath = env[fileVar]
  const directVal = env[key]

  if (filePath && filePath.length > 0) {
    try {
      return { value: readFileSync(filePath, "utf8").replace(/\r?\n$/, ""), source: "env file var" }
    } catch {
      return { source: "env file var", issue: { key: fileVar, reason: "unable to read file" } }
    }
  }

  if (directVal === undefined) {
    return { source: "default" }
  }
  return { value: directVal, source: "env" }
}

function parseRawConfig(
  rawValues: Partial<Record<ConfigKey, string>>,
  issues: { readonly key: string; readonly reason: string }[],
): AppConfig {
  const parsed = ConfigSchema.safeParse(rawValues)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = typeof issue.path[0] === "string" ? issue.path[0] : "config"
      issues.push({ key, reason: issue.message })
    }
  }
  if (issues.length > 0) {
    throw new ConfigError(issues)
  }
  return Object.freeze({ ...(parsed.data as AppConfig) })
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: LoadConfigOptions = {},
): LoadedConfig {
  const onWarn =
    options.onWarn ??
    ((msg: string) => {
      console.warn(msg)
    })
  warnUnknownCsVars(env, onWarn)

  const rawValues: Partial<Record<ConfigKey, string>> = {}
  const sources = {} as Record<ConfigKey, ConfigSource>
  const issues: { readonly key: string; readonly reason: string }[] = []

  for (const key of CONFIG_KEYS) {
    const resolved = resolveKeyFromEnv(key, env)
    sources[key] = resolved.source
    if (resolved.value !== undefined) {
      rawValues[key] = resolved.value
    }
    if (resolved.issue) {
      issues.push(resolved.issue)
    }
  }

  return {
    config: parseRawConfig(rawValues, issues),
    sources: Object.freeze({ ...sources }),
  }
}

export function loadConfigOrExit(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: LoadConfigOptions = {},
): LoadedConfig {
  try {
    return loadConfig(env, options)
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message)
      process.exit(1)
    }
    throw err
  }
}
