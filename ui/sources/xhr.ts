import { ApiClientError, parseProblemResponse } from "../api/client"

export interface XhrUploadProgressEvent {
  readonly loaded: number
  readonly total: number
  readonly lengthComputable: boolean
}

export interface XhrUploadTarget {
  addEventListener: (type: "progress", listener: (e: XhrUploadProgressEvent) => void) => void
}

export interface XhrLike {
  readonly upload: XhrUploadTarget
  readonly status: number
  readonly statusText: string
  readonly responseText: string
  addEventListener: (type: "load" | "error" | "abort", listener: () => void) => void
  open: (method: string, url: string) => void
  setRequestHeader: (name: string, value: string) => void
  getResponseHeader: (name: string) => string | null
  send: (body: Blob | ArrayBuffer | Uint8Array) => void
  abort: () => void
}

export type XhrFactory = () => XhrLike

export interface UploadContentResponse {
  readonly id: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly state: "hashing"
}

export function defaultCreateXhr(): XhrLike {
  return new XMLHttpRequest() as unknown as XhrLike
}

function readXhrHeaders(xhr: XhrLike): Headers {
  const headers = new Headers()
  for (const name of ["Content-Type", "X-Request-Id", "Retry-After"]) {
    const val = xhr.getResponseHeader(name)
    if (val) headers.set(name, val)
  }
  return headers
}

function handleXhrLoad(
  xhr: XhrLike,
  resolve: (value: UploadContentResponse) => void,
  reject: (err: Error) => void,
): void {
  const headers = readXhrHeaders(xhr)
  if (xhr.status >= 200 && xhr.status < 300) {
    try {
      resolve(JSON.parse(xhr.responseText) as UploadContentResponse)
    } catch {
      reject(
        new ApiClientError({
          code: "internal",
          status: xhr.status,
          requestId: headers.get("X-Request-Id") ?? "",
          title: "Invalid upload response",
          detail: "Unable to parse upload response",
        }),
      )
    }
    return
  }

  const synthetic = new Response(xhr.responseText, { status: xhr.status, statusText: xhr.statusText, headers })
  void parseProblemResponse(synthetic).then(
    (problem) => { reject(new ApiClientError(problem)) },
    (err: unknown) => { reject(err instanceof Error ? err : new Error(String(err))) },
  )
}

function wireXhrEvents(params: {
  readonly xhr: XhrLike
  readonly file: File
  readonly cleanup: () => void
  readonly onPercent: (percent: number) => void
  readonly resolve: (value: UploadContentResponse) => void
  readonly reject: (err: Error) => void
}): void {
  const { xhr, file, cleanup, onPercent, resolve, reject } = params
  xhr.upload.addEventListener("progress", (ev) => {
    const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size
    if (total > 0) onPercent(Math.max(0, Math.min(100, Math.round((ev.loaded / total) * 100))))
  })
  xhr.addEventListener("error", () => {
    cleanup()
    reject(new ApiClientError({ code: "offline", status: 0, requestId: "", title: "Upload failed", detail: "Network error during upload" }))
  })
  xhr.addEventListener("abort", () => {
    cleanup()
    reject(new DOMException("Aborted", "AbortError"))
  })
  xhr.addEventListener("load", () => {
    cleanup()
    handleXhrLoad(xhr, resolve, reject)
  })
}

export function putContentWithXhr(params: {
  readonly url: string
  readonly file: File
  readonly createXhr: XhrFactory
  readonly signal?: AbortSignal
  readonly onPercent: (percent: number) => void
}): Promise<UploadContentResponse> {
  const xhr = params.createXhr()
  return new Promise<UploadContentResponse>((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"))
      return
    }
    const onAbortSignal = (): void => {
      xhr.abort()
      reject(new DOMException("Aborted", "AbortError"))
    }
    const cleanup = (): void => { params.signal?.removeEventListener("abort", onAbortSignal) }
    params.signal?.addEventListener("abort", onAbortSignal, { once: true })

    xhr.open("PUT", params.url)
    xhr.setRequestHeader("Content-Type", params.file.type || "application/pdf")
    wireXhrEvents({ xhr, file: params.file, cleanup, onPercent: params.onPercent, resolve, reject })
    xhr.send(params.file)
  })
}
