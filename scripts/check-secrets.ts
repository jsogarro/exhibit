import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface SecretCheckOptions {
  readonly gitleaksBin?: string
  readonly requireGitleaks?: boolean
  readonly scanGitHistory?: boolean
}

export interface SecretCheckResult {
  readonly ok: boolean
  readonly skipped: boolean
  readonly output: string
}

const CUSTOM_GITLEAKS_CONFIG = `[extend]
useDefault = true

[allowlist]
paths = [
  '''(^|/)node_modules/''',
  '''(^|/)\\.next/''',
  '''(^|/)coverage/''',
  '''(^|/)reports/''',
  '''(^|/)test-results/''',
  '''(^|/)playwright-report/''',
]

[[rules]]
id = "exhibit-api-key"
description = "Exhibit scoped API key"
regex = '''csk_[0-9a-f]{8}_[0-9a-f]{64}'''

[[rules]]
id = "openrouter-api-key"
description = "OpenRouter API key"
regex = '''sk-or-v1-[0-9a-f]{32,}'''

[[rules]]
id = "google-api-key-prefix"
description = "Google API key"
regex = '''AIza[0-9A-Za-z_-]{35}'''
`

export function checkSecrets(
  targetDir: string,
  options: SecretCheckOptions = {},
): SecretCheckResult {
  const bin = options.gitleaksBin ?? "gitleaks"
  const required = options.requireGitleaks ?? process.env.REQUIRE_GITLEAKS === "1"

  const probe = spawnSync(bin, ["version"], { encoding: "utf8" })
  if (probe.error || probe.status !== 0) {
    const message = `gitleaks binary not available (${bin})`
    if (required) {
      return { ok: false, skipped: false, output: `REQUIRE_GITLEAKS=1: ${message}` }
    }
    console.warn(`SKIPPED: ${message}`)
    return { ok: true, skipped: true, output: `skipped: ${message}` }
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "exhibit-gl-"))
  try {
    const cfgPath = path.join(tmpDir, "gitleaks.toml")
    writeFileSync(cfgPath, CUSTOM_GITLEAKS_CONFIG, "utf8")
    const args = options.scanGitHistory
      ? ["detect", "--source", targetDir, "--config", cfgPath, "--redact", "--no-banner"]
      : ["detect", "--no-git", "--source", targetDir, "--config", cfgPath, "--redact", "--no-banner"]

    const res = spawnSync(bin, args, { encoding: "utf8" })
    if (res.error) {
      return { ok: false, skipped: false, output: res.error.message }
    }
    const output = `${res.stdout}${res.stderr}`.trim()
    return { ok: res.status === 0, skipped: false, output }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const srcIdx = process.argv.indexOf("--source")
  const target =
    srcIdx !== -1 && process.argv[srcIdx + 1] ? path.resolve(process.argv[srcIdx + 1]) : process.cwd()
  const scanGitHistory = process.argv.includes("--git")
  const result = checkSecrets(target, { scanGitHistory })
  if (!result.ok) {
    console.error(result.output || "Secret scan failed")
    process.exit(1)
  }
}
