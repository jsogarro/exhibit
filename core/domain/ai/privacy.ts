import { z } from "zod"

export const PRIVACY_LEVELS = ["any", "no_train", "zdr", "local_only"] as const
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number]
export const PrivacyLevelSchema = z.enum(PRIVACY_LEVELS)

export const DEFAULT_PRIVACY_LEVEL: PrivacyLevel = "no_train"

export const PRIVACY_RANK: Readonly<Record<PrivacyLevel, number>> = {
  any: 0,
  no_train: 1,
  zdr: 2,
  local_only: 3,
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

export interface PrivacyWireFlags {
  readonly data_collection: "allow" | "deny"
  readonly zdr: boolean
  readonly allow_fallbacks: boolean
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  if (!URL.canParse(baseUrl)) {
    return false
  }
  const parsed = new URL(baseUrl)
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false
  }
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

export function privacyWireFlags(
  level: PrivacyLevel,
  rowAllowFallbacks: boolean,
): PrivacyWireFlags {
  if (level === "any") {
    return { data_collection: "allow", zdr: false, allow_fallbacks: rowAllowFallbacks }
  }
  if (level === "no_train") {
    return { data_collection: "deny", zdr: false, allow_fallbacks: rowAllowFallbacks }
  }
  if (level === "zdr") {
    return { data_collection: "deny", zdr: true, allow_fallbacks: rowAllowFallbacks }
  }
  return { data_collection: "deny", zdr: false, allow_fallbacks: false }
}

export function formatFirstRunPrivacyNotice(level: PrivacyLevel): string {
  return `Model routing privacy level: ${level} (default: ${DEFAULT_PRIVACY_LEVEL}; override with CS_PRIVACY_LEVEL)`
}
