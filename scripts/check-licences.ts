import { existsSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

export interface LockfilePackage {
  readonly name?: string
  readonly version?: string
  readonly license?: string
  readonly dev?: boolean
  readonly devOptional?: boolean
  readonly optional?: boolean
}

export interface Lockfile {
  readonly packages: Readonly<Record<string, LockfilePackage>>
}

export interface LicenceCheckResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

const ALLOWED_LICENCES = new Set([
  "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC",
  "0BSD", "BlueOak-1.0.0", "CC0-1.0", "Python-2.0", "Zlib", "OFL-1.1", "MPL-2.0",
])

interface LicenceException {
  readonly matchName: (name: string) => boolean
  readonly expression: string
  readonly requireOptional: boolean
}

const EXCEPTIONS: readonly LicenceException[] = [
  { matchName: (n) => n === "caniuse-lite", expression: "CC-BY-4.0", requireOptional: false },
  { matchName: (n) => n.startsWith("@img/sharp-libvips-"), expression: "LGPL-3.0-or-later", requireOptional: true },
  { matchName: (n) => n.startsWith("@img/sharp-win32-"), expression: "Apache-2.0 AND LGPL-3.0-or-later", requireOptional: true },
  { matchName: (n) => n === "@img/sharp-wasm32", expression: "Apache-2.0 AND LGPL-3.0-or-later AND MIT", requireOptional: true },
]

interface Token {
  readonly type: "LPAREN" | "RPAREN" | "AND" | "OR" | "ID"
  readonly value: string
}

function tokenizeSpdx(expr: string): Token[] {
  const raw = expr.match(/\(|\)|[^\s()]+/g) ?? []
  return raw.map((word) => {
    if (word === "(") {
      return { type: "LPAREN", value: word }
    }
    if (word === ")") {
      return { type: "RPAREN", value: word }
    }
    if (word === "AND" || word === "OR") {
      return { type: word, value: word }
    }
    return { type: "ID", value: word }
  })
}

export function evaluateSpdx(expression: string): boolean {
  const tokens = tokenizeSpdx(expression.trim())
  if (tokens.length === 0) {
    return false
  }
  const state = { pos: 0 }

  const parseAtom = (): boolean => {
    const tok = tokens[state.pos] as Token | undefined
    if (!tok) {
      throw new Error("Unexpected end")
    }
    if (tok.type === "LPAREN") {
      state.pos += 1
      const inner = parseOr()
      if ((tokens[state.pos] as Token | undefined)?.type !== "RPAREN") {
        throw new Error("Unclosed paren")
      }
      state.pos += 1
      return inner
    }
    if (tok.type !== "ID") {
      throw new Error(`Unexpected token ${tok.value}`)
    }
    state.pos += 1
    return ALLOWED_LICENCES.has(tok.value)
  }

  const parseAnd = (): boolean => {
    let left = parseAtom()
    while ((tokens[state.pos] as Token | undefined)?.type === "AND") {
      state.pos += 1
      left = parseAtom() && left
    }
    return left
  }

  const parseOr = (): boolean => {
    let left = parseAnd()
    while ((tokens[state.pos] as Token | undefined)?.type === "OR") {
      state.pos += 1
      left = parseAnd() || left
    }
    return left
  }

  try {
    return parseOr() && state.pos === tokens.length
  } catch {
    return false
  }
}

export function packageNameFromLockKey(pkgKey: string, entry: LockfilePackage): string {
  if (entry.name) {
    return entry.name
  }
  const idx = pkgKey.lastIndexOf("node_modules/")
  return idx === -1 ? pkgKey : pkgKey.slice(idx + "node_modules/".length)
}

export function isPackageLicenceAllowed(
  name: string,
  expression: string | undefined,
  optional: boolean,
): boolean {
  if (!expression?.trim()) {
    return false
  }
  const trimmed = expression.trim()
  const matchedException = EXCEPTIONS.some(
    (exc) => exc.matchName(name) && exc.expression === trimmed && (!exc.requireOptional || optional),
  )
  return matchedException || evaluateSpdx(trimmed)
}

export function generateThirdPartyLicences(lock: Lockfile): string {
  const rows: { readonly name: string; readonly version: string; readonly license: string }[] = []
  const seen = new Set<string>()
  let hasCaniuseLite = false

  for (const [pkgKey, entry] of Object.entries(lock.packages)) {
    if (pkgKey === "" || entry.dev || entry.devOptional) {
      continue
    }
    const name = packageNameFromLockKey(pkgKey, entry)
    const version = entry.version ?? "unknown"
    const dedupKey = `${name}@${version}`
    if (seen.has(dedupKey)) {
      continue
    }
    seen.add(dedupKey)
    hasCaniuseLite = hasCaniuseLite || name === "caniuse-lite"
    rows.push({ name, version, license: entry.license ?? "UNKNOWN" })
  }

  const sorted = rows.toSorted(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  )
  const lines = [
    "# Third-Party Licences (Runtime Dependencies)",
    "",
    "Generated from package-lock.json by `npm run licences:write`.",
    "",
    ...sorted.map((r) => `- ${r.name}@${r.version} — ${r.license}`),
  ]
  if (hasCaniuseLite) {
    lines.push(
      "",
      "## Attributions",
      "",
      "- caniuse-lite: browser compatibility data licensed under CC-BY-4.0 (https://github.com/browserslist/caniuse-lite).",
    )
  }
  return `${lines.join("\n")}\n`
}

function checkRootLegalFiles(rootDir: string): string[] {
  const errors: string[] = []
  const licensePath = path.join(rootDir, "LICENSE")
  if (existsSync(licensePath)) {
    const text = readFileSync(licensePath, "utf8")
    if (!text.includes("Apache License") || !text.includes("Version 2.0")) {
      errors.push("LICENSE must be Apache-2.0")
    }
  } else {
    errors.push("Missing LICENSE file")
  }

  const noticePath = path.join(rootDir, "NOTICE")
  if (existsSync(noticePath)) {
    const text = readFileSync(noticePath, "utf8")
    if (!text.includes("libvips") || !text.includes("LGPL-3.0-or-later")) {
      errors.push("NOTICE must name libvips as LGPL-3.0-or-later with its source URL")
    }
  } else {
    errors.push("Missing NOTICE file")
  }
  return errors
}

export function checkLicences(rootDir: string): LicenceCheckResult {
  const errors = checkRootLegalFiles(rootDir)
  const lockPath = path.join(rootDir, "package-lock.json")
  if (!existsSync(lockPath)) {
    return { ok: false, errors: [...errors, "Missing package-lock.json"] }
  }

  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lockfile
  for (const [pkgKey, entry] of Object.entries(lock.packages)) {
    if (pkgKey === "") {
      continue
    }
    const name = packageNameFromLockKey(pkgKey, entry)
    const optional = Boolean(entry.optional)
    if (!isPackageLicenceAllowed(name, entry.license, optional)) {
      errors.push(
        `Disallowed licence for ${name}@${entry.version ?? "unknown"}: ${entry.license ?? "(missing)"} (optional=${String(optional)})`,
      )
    }
  }

  const expectedThirdParty = generateThirdPartyLicences(lock)
  const thirdPartyPath = path.join(rootDir, "THIRD_PARTY_LICENSES")
  if (existsSync(thirdPartyPath)) {
    if (readFileSync(thirdPartyPath, "utf8") !== expectedThirdParty) {
      errors.push("THIRD_PARTY_LICENSES is stale (run npm run licences:write)")
    }
  } else {
    errors.push("Missing THIRD_PARTY_LICENSES (run npm run licences:write)")
  }
  return { ok: errors.length === 0, errors }
}

const entryArg = process.argv[1]
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  const rootDir = process.cwd()
  if (process.argv.includes("--write")) {
    const lock = JSON.parse(readFileSync(path.join(rootDir, "package-lock.json"), "utf8")) as Lockfile
    writeFileSync(path.join(rootDir, "THIRD_PARTY_LICENSES"), generateThirdPartyLicences(lock), "utf8")
    console.log("Wrote THIRD_PARTY_LICENSES")
    process.exit(0)
  }
  const result = checkLicences(rootDir)
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(err)
    }
    process.exit(1)
  }
}
