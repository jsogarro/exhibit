import crypto from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

import type { CursorSigner } from "../../domain/search/cursor"

export function cursorSecretPath(dataRoot: string): string {
  return path.join(dataRoot, "secrets", "cursor-hmac")
}

export function ensureCursorSecret(dataRoot: string): string {
  const secretPath = cursorSecretPath(dataRoot)
  mkdirSync(path.dirname(secretPath), { recursive: true, mode: 0o700 })

  if (existsSync(/*turbopackIgnore: true*/ secretPath)) {
    const existing = readFileSync(/*turbopackIgnore: true*/ secretPath, "utf8").trim()
    if (existing.length > 0) {
      chmodSync(secretPath, 0o600)
      return existing
    }
  }

  const secret = crypto.randomBytes(32).toString("hex")
  writeFileSync(secretPath, `${secret}\n`, { encoding: "utf8", mode: 0o600 })
  chmodSync(secretPath, 0o600)
  return secret
}

export function createHmacCursorSigner(getSecret: () => string): CursorSigner {
  const compute = (payload: string): string =>
    crypto.createHmac("sha256", getSecret()).update(payload).digest("base64url")

  return {
    sign(payload: string): string {
      return compute(payload)
    },
    verify(payload: string, signature: string): boolean {
      const expected = Buffer.from(compute(payload), "utf8")
      const candidate = Buffer.from(signature, "utf8")
      if (expected.length !== candidate.length) {
        crypto.timingSafeEqual(expected, expected)
        return false
      }
      return crypto.timingSafeEqual(expected, candidate)
    },
  }
}
