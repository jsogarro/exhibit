import type { Hasher } from "../ids"

const HARNESS_ONLY_ROW_KEYS = new Set(["candidate", "measure", "gate"])

export function compareUtf16CodeUnits(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i)
    if (diff !== 0) {
      return diff
    }
  }
  return a.length - b.length
}

function serializeJcsNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError(`Non-finite number cannot be JCS-canonicalized: ${String(value)}`)
  }
  if (Object.is(value, -0) || value === 0) {
    return "0"
  }
  return JSON.stringify(value)
}

export function canonicalizeJcs(value: unknown): string {
  if (value === null) return "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") return serializeJcsNumber(value)
  if (typeof value === "string") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",")}]`
  }
  if (typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .toSorted(compareUtf16CodeUnits)
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcs(record[k])}`)
    return `{${parts.join(",")}}`
  }
  throw new TypeError(`Unsupported value type for JCS canonicalization: ${typeof value}`)
}

export function stripHarnessRowFields(row: object): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(row)) {
    if (!HARNESS_ONLY_ROW_KEYS.has(key) && val !== undefined) {
      cleaned[key] = val
    }
  }
  return cleaned
}

export function computeRowVersion(row: object, hasher: Hasher): string {
  return hasher.sha256(canonicalizeJcs(stripHarnessRowFields(row)))
}

export function computeTableVersion(rows: readonly object[], hasher: Hasher): string {
  return hasher.sha256(canonicalizeJcs(rows.map((row) => stripHarnessRowFields(row))))
}
