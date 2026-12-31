import { spawnSync } from "node:child_process"

export function requireGitleaks(options: {
  readonly bin?: string
  readonly requireFlag?: boolean
} = {}): string | null {
  const bin = options.bin ?? "gitleaks"
  const required = options.requireFlag ?? process.env.REQUIRE_GITLEAKS === "1"
  const probe = spawnSync(bin, ["version"], { encoding: "utf8" })
  if (!probe.error && probe.status === 0) {
    return bin
  }
  const message = `gitleaks binary not available (${bin})`
  if (required) {
    throw new Error(`REQUIRE_GITLEAKS=1: ${message}`)
  }
  console.warn(`SKIPPED: ${message}`)
  return null
}
