import { z } from "zod"

export const PROBLEM_CODES = [
  "invalid_parameter",
  "invalid_cursor",
  "workspace_required",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "precondition_failed",
  "precondition_required",
  "idempotency_key_required",
  "idempotency_key_reuse",
  "idempotency_in_progress",
  "unsupported_media_type",
  "not_pdf",
  "payload_too_large",
  "too_many_pages",
  "page_too_large",
  "pdf_encrypted",
  "zero_pages",
  "unreadable",
  "disk_full",
  "duplicate",
  "approval_ceiling_exceeded",
  "checksum_mismatch",
  "rate_limited",
  "budget_exhausted",
  "url_expired",
  "owner_inactive",
  "catalog_busy",
  "maintenance_in_progress",
  "storage_full",
  "mode_requires_post",
  "capability_unavailable",
  "internal",
] as const

export type ProblemCode = (typeof PROBLEM_CODES)[number]

export interface ProblemFieldError {
  readonly pointer: string
  readonly message: string
}

export const ProblemFieldErrorSchema = z.object({
  pointer: z.string(),
  message: z.string(),
})

export const ProblemBodySchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string(),
  code: z.enum(PROBLEM_CODES),
  requestId: z.string(),
  errors: z.array(ProblemFieldErrorSchema).optional(),
  duplicateOfDocumentId: z.string().optional(),
  rejectionCode: z.string().optional(),
})

export type ProblemBody = z.infer<typeof ProblemBodySchema>

export interface ProblemErrorDetails {
  readonly title: string
  readonly detail?: string
  readonly errors?: readonly ProblemFieldError[]
  readonly headers?: Readonly<Record<string, string>>
  readonly duplicateOfDocumentId?: string
  readonly rejectionCode?: string
}

export class ProblemError extends Error {
  readonly status: number
  readonly code: ProblemCode
  readonly title: string
  readonly detail: string
  readonly errors?: readonly ProblemFieldError[]
  readonly headers?: Readonly<Record<string, string>>
  readonly duplicateOfDocumentId?: string
  readonly rejectionCode?: string

  constructor(status: number, code: ProblemCode, info: string | ProblemErrorDetails) {
    const title = typeof info === "string" ? info : info.title
    const detail = typeof info === "string" ? info : (info.detail ?? info.title)
    super(detail)
    this.name = "ProblemError"
    this.status = status
    this.code = code
    this.title = title
    this.detail = detail
    this.errors = typeof info === "string" ? undefined : info.errors
    this.headers = typeof info === "string" ? undefined : info.headers
    this.duplicateOfDocumentId = typeof info === "string" ? undefined : info.duplicateOfDocumentId
    this.rejectionCode = typeof info === "string" ? undefined : info.rejectionCode
  }
}

function isCatalogBusy(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false
  }
  const code = (err as { readonly code?: string }).code
  return err.name === "CatalogBusyError" || code === "busy"
}

function isInvalidCursor(err: unknown): boolean {
  return err instanceof Error && (err as { readonly code?: string }).code === "invalid_cursor"
}

function isBudgetExhausted(err: unknown): err is Error & { readonly retryAfterSeconds?: number } {
  return err instanceof Error && (err as { readonly code?: string }).code === "budget_exhausted"
}

export function problemResponse(
  err: unknown,
  requestId: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Response {
  let status = 500
  let code: ProblemCode = "internal"
  let title = "Internal Server Error"
  let detail = "An internal error occurred"
  let errors: readonly ProblemFieldError[] | undefined
  let duplicateOfDocumentId: string | undefined
  let rejectionCode: string | undefined
  const headers = new Headers(extraHeaders)

  if (err instanceof ProblemError) {
    status = err.status
    code = err.code
    title = err.title
    detail = err.detail
    errors = err.errors
    duplicateOfDocumentId = err.duplicateOfDocumentId
    rejectionCode = err.rejectionCode
    if (err.headers) {
      for (const [k, v] of Object.entries(err.headers)) {
        headers.set(k, v)
      }
    }
  } else if (isCatalogBusy(err)) {
    status = 503
    code = "maintenance_in_progress"
    title = "Service Unavailable"
    detail = "Catalog is temporarily busy"
    headers.set("Retry-After", "1")
  } else if (isInvalidCursor(err)) {
    status = 400
    code = "invalid_cursor"
    title = "Invalid Cursor"
    detail = "The pagination cursor is invalid"
  } else if (isBudgetExhausted(err)) {
    status = 429
    code = "budget_exhausted"
    title = "Budget Exhausted"
    detail = err.message
    headers.set("Retry-After", String(Math.max(1, err.retryAfterSeconds ?? 60)))
  }

  headers.set("Content-Type", "application/problem+json")
  headers.set("X-Request-Id", requestId)

  const body: ProblemBody = {
    type: `urn:exhibit:problem:${code}`,
    title,
    status,
    detail,
    code,
    requestId,
    ...(errors && errors.length > 0 ? { errors: [...errors] } : {}),
    ...(duplicateOfDocumentId ? { duplicateOfDocumentId } : {}),
    ...(rejectionCode ? { rejectionCode } : {}),
  }

  return new Response(JSON.stringify(body), { status, headers })
}
