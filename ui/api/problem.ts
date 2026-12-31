import type { components } from "./schema"

export type GeneratedProblem = components["schemas"]["Problem"]
export type GeneratedProblemCode = GeneratedProblem["code"]

export type UiProblemCode =
  | GeneratedProblemCode
  | "offline"
  | "policy"
  | "render_sandbox_unavailable"
  | "inaccessible"

export interface ParsedProblem {
  readonly code: string
  readonly status: number
  readonly requestId: string
  readonly title: string
  readonly detail: string
  readonly retryAfterMs?: number
  readonly duplicateOfDocumentId?: string
  readonly rejectionCode?: string
  readonly errors?: readonly { readonly pointer: string; readonly message: string }[]
}

const DEFAULT_ERROR_TITLE = "Request failed"

export class ApiClientError extends Error implements ParsedProblem {
  readonly code: string
  readonly status: number
  readonly requestId: string
  readonly title: string
  readonly detail: string
  readonly retryAfterMs?: number
  readonly duplicateOfDocumentId?: string
  readonly rejectionCode?: string
  readonly errors?: readonly { readonly pointer: string; readonly message: string }[]

  constructor(problem: ParsedProblem) {
    super(problem.detail || problem.title || problem.code)
    this.name = "ApiClientError"
    this.code = problem.code
    this.status = problem.status
    this.requestId = problem.requestId
    this.title = problem.title
    this.detail = problem.detail
    this.retryAfterMs = problem.retryAfterMs
    this.duplicateOfDocumentId = problem.duplicateOfDocumentId
    this.rejectionCode = problem.rejectionCode
    this.errors = problem.errors
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000
  }
  const dateMs = Date.parse(trimmed)
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - Date.now())
}

function fallbackCodeForStatus(status: number): UiProblemCode {
  return status >= 500 ? "offline" : "internal"
}

function normalizeParsedJson(
  raw: Partial<GeneratedProblem>,
  meta: { readonly status: number; readonly statusText: string; readonly requestId: string; readonly retryAfterMs?: number },
): ParsedProblem {
  return {
    code: typeof raw.code === "string" ? raw.code : fallbackCodeForStatus(meta.status),
    status: typeof raw.status === "number" ? raw.status : meta.status,
    requestId: typeof raw.requestId === "string" ? raw.requestId : meta.requestId,
    title: typeof raw.title === "string" ? raw.title : meta.statusText || DEFAULT_ERROR_TITLE,
    detail: typeof raw.detail === "string" ? raw.detail : "",
    retryAfterMs: meta.retryAfterMs,
    duplicateOfDocumentId: typeof raw.duplicateOfDocumentId === "string" ? raw.duplicateOfDocumentId : undefined,
    rejectionCode: typeof raw.rejectionCode === "string" ? raw.rejectionCode : undefined,
    errors: Array.isArray(raw.errors) ? raw.errors : undefined,
  }
}

export async function parseProblemResponse(response: Response): Promise<ParsedProblem> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"))
  const requestId = response.headers.get("X-Request-Id") ?? ""
  const contentType = response.headers.get("Content-Type") ?? ""
  const isJson = contentType.includes("application/problem+json") || contentType.includes("application/json")
  const fallbackTitle = response.statusText || DEFAULT_ERROR_TITLE

  if (!isJson) {
    return {
      code: fallbackCodeForStatus(response.status),
      status: response.status,
      requestId,
      title: fallbackTitle,
      detail: response.status >= 500 ? "Server returned a non-JSON error response" : DEFAULT_ERROR_TITLE,
      retryAfterMs,
    }
  }

  try {
    const raw = (await response.json()) as Partial<GeneratedProblem>
    return normalizeParsedJson(raw, { status: response.status, statusText: response.statusText, requestId, retryAfterMs })
  } catch {
    return {
      code: fallbackCodeForStatus(response.status),
      status: response.status,
      requestId,
      title: fallbackTitle,
      detail: "Unable to parse error payload",
      retryAfterMs,
    }
  }
}

export function createOfflineProblem(detail: string): ParsedProblem {
  return {
    code: "offline",
    status: 0,
    requestId: "",
    title: "Offline",
    detail,
  }
}
