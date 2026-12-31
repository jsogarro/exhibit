import { z } from "zod"

import { DEFAULT_PRIVACY_LEVEL, PRIVACY_LEVELS } from "../domain/ai/privacy"

export const CS_DB_BUSY_TIMEOUT_DEFAULT_MS = 5_000
export const CS_DB_BUSY_TIMEOUT_MAX_MS = 30_000

const safePathSchema = z
  .string()
  .refine((v) => v.trim().length > 0, "must be a non-empty path")
  .refine((v) => !/[\0\r\n]/.test(v), "must not contain control characters")

const optionalPathSchema = z
  .string()
  .optional()
  .refine((v) => v === undefined || v.trim().length > 0, "must be a non-empty path when set")
  .refine((v) => v === undefined || !/[\0\r\n]/.test(v), "must not contain control characters")

const optionalSecretSchema = z
  .string()
  .optional()
  .refine(
    (v) => v === undefined || (v.trim().length > 0 && !/\s/.test(v) && !/[\0\r\n]/.test(v)),
    "must be a non-empty token with no whitespace",
  )

function positiveIntSchema(defaultValue: number, maxValue?: number) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return defaultValue
      }
      const trimmed = raw.trim()
      if (!/^\d+$/.test(trimmed)) {
        ctx.addIssue({ code: "custom", message: "must be a positive integer" })
        return z.NEVER
      }
      const n = Number(trimmed)
      if (!Number.isSafeInteger(n) || n <= 0) {
        ctx.addIssue({ code: "custom", message: "must be a positive integer" })
        return z.NEVER
      }
      if (maxValue !== undefined && n > maxValue) {
        ctx.addIssue({ code: "custom", message: `must be at most ${String(maxValue)}` })
        return z.NEVER
      }
      return n
    })
}

function nonNegativeNumberSchema(defaultValue: number) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return defaultValue
      }
      const trimmed = raw.trim()
      if (trimmed.length === 0 || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
        ctx.addIssue({ code: "custom", message: "must be a non-negative number" })
        return z.NEVER
      }
      const n = Number(trimmed)
      if (!Number.isFinite(n) || n < 0) {
        ctx.addIssue({ code: "custom", message: "must be a non-negative number" })
        return z.NEVER
      }
      return n
    })
}

function positiveNumberSchema(defaultValue: number) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return defaultValue
      }
      const trimmed = raw.trim()
      if (trimmed.length === 0 || !/^\d+(?:\.\d+)?$/.test(trimmed)) {
        ctx.addIssue({ code: "custom", message: "must be a positive number" })
        return z.NEVER
      }
      const n = Number(trimmed)
      if (!Number.isFinite(n) || n <= 0) {
        ctx.addIssue({ code: "custom", message: "must be a positive number" })
        return z.NEVER
      }
      return n
    })
}

const parserSandboxSchema = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined) {
      return "auto" as const
    }
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === "auto" || trimmed === "full" || trimmed === "limited") {
      return trimmed
    }
    ctx.addIssue({ code: "custom", message: "must be one of auto, full, limited" })
    return z.NEVER
  })

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

const loopbackHostSchema = z
  .string()
  .default("127.0.0.1")
  .transform((v) => v.trim())
  .refine(
    (v) => LOOPBACK_BIND_HOSTS.has(v.toLowerCase()),
    "must be a loopback address (127.0.0.1, localhost, or ::1)",
  )

const privacyLevelSchema = z
  .string()
  .default(DEFAULT_PRIVACY_LEVEL)
  .transform((v) => v.trim())
  .pipe(z.enum(PRIVACY_LEVELS))

const modelBaseUrlSchema = z
  .string()
  .default("https://openrouter.ai/api/v1")
  .transform((v) => v.trim().replace(/\/+$/, ""))
  .refine((v) => {
    if (!URL.canParse(v)) {
      return false
    }
    const parsed = new URL(v)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  }, "must be a valid http:// or https:// URL")

const vectorStoreSchema = z
  .string()
  .optional()
  .transform((raw, ctx) => {
    if (raw === undefined) {
      return "sqlite-vec" as const
    }
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === "sqlite-vec" || trimmed === "none") {
      return trimmed
    }
    ctx.addIssue({ code: "custom", message: "must be one of sqlite-vec, none" })
    return z.NEVER
  })

function booleanEnvSchema(defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return defaultValue
      }
      const trimmed = raw.trim().toLowerCase()
      if (trimmed === "true" || trimmed === "1") return true
      if (trimmed === "false" || trimmed === "0") return false
      ctx.addIssue({ code: "custom", message: "must be true or false" })
      return z.NEVER
    })
}

function assetWidthsSchema(defaultWidths: readonly number[]) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined) {
        return [...defaultWidths]
      }
      const parts = raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      if (parts.length === 0) {
        ctx.addIssue({ code: "custom", message: "must be a comma-separated list of positive integers" })
        return z.NEVER
      }
      const parsed: number[] = []
      for (const p of parts) {
        if (!/^\d+$/.test(p)) {
          ctx.addIssue({ code: "custom", message: "must contain only positive integers" })
          return z.NEVER
        }
        const n = Number(p)
        if (!Number.isSafeInteger(n) || n <= 0) {
          ctx.addIssue({ code: "custom", message: "must contain only positive integers" })
          return z.NEVER
        }
        parsed.push(n)
      }
      return Array.from(new Set(parsed)).toSorted((a, b) => a - b)
    })
}

export const DEFAULT_ASSET_WIDTHS = [320, 480, 640, 960, 1280, 1920] as const

export const ConfigSchema = z.object({
  CS_DATA_ROOT: safePathSchema.default("./data"),
  CS_BACKUP_DIR: optionalPathSchema,
  OPENROUTER_API_KEY: optionalSecretSchema,
  CS_DB_BUSY_TIMEOUT_MS: positiveIntSchema(CS_DB_BUSY_TIMEOUT_DEFAULT_MS, CS_DB_BUSY_TIMEOUT_MAX_MS),
  CS_RETENTION_JOB_DAYS: positiveIntSchema(30),
  CS_RETENTION_AUDIT_DAYS: positiveIntSchema(400),
  CS_RETENTION_PRE_MIGRATE_DAYS: positiveIntSchema(30),
  CS_TRASH_DAYS: positiveIntSchema(30),
  CS_PURGE_COMPACT_WAIT_S: positiveIntSchema(300),
  CS_PURGE_COMPACT_MAX_S: positiveIntSchema(3_600),
  CS_PURGE_COMPACT_MAX_QUEUE_S: positiveIntSchema(3_600),
  CS_PURGE_COMPACT_DEFER_MAX: positiveIntSchema(24),
  CS_ASSET_WIDTHS: assetWidthsSchema(DEFAULT_ASSET_WIDTHS),
  CS_SSE_MAX_PER_PRINCIPAL: positiveIntSchema(5),
  CS_JOB_LEASE_MS: positiveIntSchema(60_000),
  CS_BLOBS_LEASE_WAIT_MS: positiveIntSchema(300_000),
  CS_WORKER_CONCURRENCY: positiveIntSchema(2),
  CS_JOB_MAX_RUNNING_PER_WORKSPACE: positiveIntSchema(2),
  CS_BIND_HOST: loopbackHostSchema,
  CS_CONFIG_DIR: optionalPathSchema,
  CS_MAX_UPLOAD_MB: positiveIntSchema(100),
  CS_MAX_PAGES: positiveIntSchema(1_000),
  CS_MAX_PAGE_POINTS: positiveIntSchema(3_000),
  CS_RENDER_BYTES_PER_PAGE: positiveIntSchema(262_144),
  CS_INGEST_AUTO_APPROVE_USD: nonNegativeNumberSchema(2),
  CS_INGEST_MAX_USD_PER_DOCUMENT: positiveNumberSchema(20),
  CS_PARSER_SANDBOX: parserSandboxSchema,
  CS_PRIVACY_LEVEL: privacyLevelSchema,
  CS_MODEL_RULES_FILE: optionalPathSchema,
  CS_MODEL_BASE_URL: modelBaseUrlSchema,
  CS_VECTOR_STORE: vectorStoreSchema,
  CS_INDEX_IMAGES: booleanEnvSchema(false),
  CS_INDEX_BATCH_SIZE: positiveIntSchema(64),
  CS_DASHBOARD_MAX_CALLS: positiveIntSchema(8, 8),
  CS_DASHBOARD_MAX_WIDGETS: positiveIntSchema(12, 12),
  CS_DASHBOARD_MAX_ROUNDS: positiveIntSchema(5, 5),
  CS_ASK_MAX_MODEL_CALLS: positiveIntSchema(6),
  CS_ASK_MAX_RETRIEVAL_ROUNDS: positiveIntSchema(3),
  CS_ASK_MAX_RETRIES: nonNegativeNumberSchema(2).pipe(z.number().int()),
  CS_ASK_TIMEOUT_MS: positiveIntSchema(90_000),
})

export type AppConfig = Readonly<z.infer<typeof ConfigSchema>>

export type ConfigKey = keyof AppConfig

export const CONFIG_KEYS: readonly ConfigKey[] = [
  "CS_DATA_ROOT",
  "CS_BACKUP_DIR",
  "OPENROUTER_API_KEY",
  "CS_DB_BUSY_TIMEOUT_MS",
  "CS_RETENTION_JOB_DAYS",
  "CS_RETENTION_AUDIT_DAYS",
  "CS_RETENTION_PRE_MIGRATE_DAYS",
  "CS_TRASH_DAYS",
  "CS_PURGE_COMPACT_WAIT_S",
  "CS_PURGE_COMPACT_MAX_S",
  "CS_PURGE_COMPACT_MAX_QUEUE_S",
  "CS_PURGE_COMPACT_DEFER_MAX",
  "CS_ASSET_WIDTHS",
  "CS_SSE_MAX_PER_PRINCIPAL",
  "CS_JOB_LEASE_MS",
  "CS_BLOBS_LEASE_WAIT_MS",
  "CS_WORKER_CONCURRENCY",
  "CS_JOB_MAX_RUNNING_PER_WORKSPACE",
  "CS_BIND_HOST",
  "CS_CONFIG_DIR",
  "CS_MAX_UPLOAD_MB",
  "CS_MAX_PAGES",
  "CS_MAX_PAGE_POINTS",
  "CS_RENDER_BYTES_PER_PAGE",
  "CS_INGEST_AUTO_APPROVE_USD",
  "CS_INGEST_MAX_USD_PER_DOCUMENT",
  "CS_PARSER_SANDBOX",
  "CS_PRIVACY_LEVEL",
  "CS_MODEL_RULES_FILE",
  "CS_MODEL_BASE_URL",
  "CS_VECTOR_STORE",
  "CS_INDEX_IMAGES",
  "CS_INDEX_BATCH_SIZE",
  "CS_DASHBOARD_MAX_CALLS",
  "CS_DASHBOARD_MAX_WIDGETS",
  "CS_DASHBOARD_MAX_ROUNDS",
  "CS_ASK_MAX_MODEL_CALLS",
  "CS_ASK_MAX_RETRIEVAL_ROUNDS",
  "CS_ASK_MAX_RETRIES",
  "CS_ASK_TIMEOUT_MS",
] as const

export const SECRET_KEYS: ReadonlySet<ConfigKey> = new Set<ConfigKey>(["OPENROUTER_API_KEY"])
