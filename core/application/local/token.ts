import crypto from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

export const LOCAL_TOKEN_COOKIE = "cs_local_token"

export interface EnsureLocalTokenOptions {
  readonly randomBytes?: (count: number) => Uint8Array
}

export function localTokenPath(dataRoot: string): string {
  return path.join(dataRoot, "secrets", "local-token")
}

export function ensureLocalToken(dataRoot: string, options: EnsureLocalTokenOptions = {}): string {
  const tokenPath = localTokenPath(dataRoot)
  const secretsDir = path.dirname(tokenPath)
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 })

  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim()
    if (existing.length > 0) {
      chmodSync(tokenPath, 0o600)
      return existing
    }
  }

  const rand = options.randomBytes ?? ((n: number) => crypto.randomBytes(n))
  const token = Buffer.from(rand(32)).toString("hex")
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 })
  chmodSync(tokenPath, 0o600)
  return token
}

export function verifyLocalToken(expected: string, candidate: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8")
  const candidateBuf = Buffer.from(candidate, "utf8")
  if (expectedBuf.length !== candidateBuf.length) {
    // Run a dummy equal-length comparison so timingSafeEqual is always invoked without length throw
    crypto.timingSafeEqual(expectedBuf, expectedBuf)
    return false
  }
  return crypto.timingSafeEqual(expectedBuf, candidateBuf)
}

export function formatLocalTokenUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/auth/local?token=${token}`
}

export function createTokenUrlWebStartHook(
  getToken: () => string,
  write: (line: string) => void = (line) => {
    process.stdout.write(`${line}\n`)
  },
): (info: { readonly url: string }) => void {
  return ({ url }) => {
    write(`Open exhibit: ${formatLocalTokenUrl(url, getToken())}`)
  }
}
