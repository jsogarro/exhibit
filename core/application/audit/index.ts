import { ID_REGEX } from "../../domain/ids"

const ALLOWED_ID_KEY_RE = /^(?:[a-z][a-zA-Z0-9]*Id|ids|id|action|outcome|count|seq|versionNo|state|reason|code)$/

function isIdLikeScalar(value: unknown): boolean {
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return true
  }
  if (typeof value === "string") {
    return ID_REGEX.test(value) || (value.length <= 64 && !/[\r\n]/.test(value) && !/\s{2,}/.test(value))
  }
  return false
}

function assertIdValue(key: string, value: unknown): void {
  if (Array.isArray(value)) {
    if (!value.every(isIdLikeScalar)) {
      throw new Error(`Audit detail array "${key}" contains a non-id value`)
    }
    return
  }
  if (!isIdLikeScalar(value)) {
    throw new Error(`Audit detail "${key}" contains a non-id value`)
  }
}

export function assertIdsOnlyDetails(details: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(details)) {
    if (!ALLOWED_ID_KEY_RE.test(key)) {
      throw new Error(`Audit detail key "${key}" is not an allowed id-only key`)
    }
    assertIdValue(key, value)
  }
}
