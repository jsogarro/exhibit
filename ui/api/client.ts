import { ApiClientError, createOfflineProblem, parseProblemResponse } from "./problem"

export { ApiClientError, parseProblemResponse, type ParsedProblem, type UiProblemCode } from "./problem"

export interface ApiClientOptions {
  readonly fetchImpl?: typeof fetch
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly maxIdempotencyRetries?: number
}

export interface ApiRequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  readonly idempotencyKey?: string
  readonly ifMatch?: string
  readonly signal?: AbortSignal
}

export interface ApiJsonResult<T> {
  readonly status: number
  readonly data: T
  readonly etag: string | null
  readonly requestId: string
}

export interface ApiClient {
  readonly requestJson: <T>(url: string, options?: ApiRequestOptions) => Promise<ApiJsonResult<T>>
  readonly requestRaw: (url: string, options?: ApiRequestOptions) => Promise<Response>
}

export function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export function withIfMatch(etag: string | null | undefined): Readonly<Record<string, string>> {
  return etag ? { "If-Match": etag } : {}
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function isRawBody(body: unknown): body is BodyInit {
  return (
    typeof body === "string" ||
    body instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  )
}

function prepareRequestInit(options: ApiRequestOptions): RequestInit {
  const headers = new Headers(options.headers)
  if (options.idempotencyKey) headers.set("Idempotency-Key", options.idempotencyKey)
  if (options.ifMatch) headers.set("If-Match", options.ifMatch)

  let bodyInit: BodyInit | undefined
  if (options.body !== undefined) {
    if (isRawBody(options.body)) {
      bodyInit = options.body
    } else {
      headers.set("Content-Type", "application/json")
      bodyInit = JSON.stringify(options.body)
    }
  }

  return {
    method: options.method ?? "GET",
    headers,
    body: bodyInit,
    credentials: "same-origin",
    signal: options.signal,
  }
}

async function performFetch(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchImpl(url, init)
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw err
    throw new ApiClientError(createOfflineProblem(err instanceof Error ? err.message : "Network error"))
  }
}

export function createApiClient(clientOptions: ApiClientOptions = {}): ApiClient {
  const fetchImpl = clientOptions.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const sleep = clientOptions.sleep ?? defaultSleep
  const maxRetries = clientOptions.maxIdempotencyRetries ?? 3

  async function requestRaw(url: string, options: ApiRequestOptions = {}): Promise<Response> {
    const init = prepareRequestInit(options)
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const response = await performFetch(fetchImpl, url, init)
      if (response.ok) return response

      const problem = await parseProblemResponse(response)
      const shouldRetry =
        problem.status === 409 && problem.code === "idempotency_in_progress" && attempt < maxRetries
      if (!shouldRetry) {
        throw new ApiClientError(problem)
      }
      await sleep(problem.retryAfterMs ?? 1000, options.signal)
    }
    throw new ApiClientError(createOfflineProblem("Retry limit reached"))
  }

  async function requestJson<T>(url: string, options: ApiRequestOptions = {}): Promise<ApiJsonResult<T>> {
    const response = await requestRaw(url, {
      ...options,
      headers: { Accept: "application/json", ...options.headers },
    })
    const etag = response.headers.get("ETag")
    const requestId = response.headers.get("X-Request-Id") ?? ""
    if (response.status === 204) {
      return { status: response.status, data: undefined as T, etag, requestId }
    }
    const data = (await response.json()) as T
    return { status: response.status, data, etag, requestId }
  }

  return { requestJson, requestRaw }
}

export const apiClient = createApiClient()
