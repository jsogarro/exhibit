import { ApiClientError, createApiClient, createIdempotencyKey, type ParsedProblem } from "../api/client"
import { sharedConnectionBudget, type ConnectionBudget } from "../sse"
import { SOURCES_STRINGS } from "../strings/sources"
import type { DocumentEstimateLike } from "./status-line"
import {
  defaultCreateXhr,
  putContentWithXhr,
  type UploadContentResponse,
  type XhrFactory,
  type XhrLike,
  type XhrUploadProgressEvent,
} from "./xhr"

export type { UploadContentResponse, XhrFactory, XhrLike, XhrUploadProgressEvent }

export interface UploadEstimate extends DocumentEstimateLike {
  readonly calls: number
  readonly lowUsd: number
  readonly highUsd: number
  readonly densityVersion: string
  readonly placeholder: boolean
}

export interface CreateUploadResponse {
  readonly id: string
  readonly batchId: string
  readonly uploadUrl: string
  readonly method: "PUT"
  readonly expiresAt: string
}

export interface CompleteUploadResponse {
  readonly inboxItemId: string
  readonly jobId: string
  readonly duplicate: false
  readonly estimate: UploadEstimate
}

export type UploadPhase = "queued" | "hashing" | "uploading" | "completing" | "completed" | "duplicate" | "error"

export interface UploadFileProgress {
  readonly fileIndex: number
  readonly filename: string
  readonly phase: UploadPhase
  readonly percent?: number
  readonly sha256?: string
  readonly uploadId?: string
  readonly idempotencyKey?: string
  readonly estimate?: UploadEstimate
  readonly jobId?: string
  readonly duplicateOfDocumentId?: string
  readonly problem?: ParsedProblem
  readonly errorMessage?: string
}

export interface UploadPipelineDeps {
  readonly fetchImpl?: typeof fetch
  readonly createXhr?: XhrFactory
  readonly budget?: ConnectionBudget
  readonly digestSha256?: (file: File) => Promise<string>
  readonly getSubtleCrypto?: () => SubtleCrypto | undefined
  readonly onProgress?: (update: UploadFileProgress) => void
  readonly signal?: AbortSignal
  readonly autoStart?: boolean
}

export interface UploadFileOutcome {
  readonly filename: string
  readonly status: "completed" | "duplicate" | "error"
  readonly sha256?: string
  readonly uploadId?: string
  readonly idempotencyKey?: string
  readonly jobId?: string
  readonly estimate?: UploadEstimate
  readonly duplicateOfDocumentId?: string
  readonly problem?: ParsedProblem
  readonly errorMessage?: string
}

interface UploadStepMeta {
  sha256?: string
  uploadId?: string
  idempotencyKey?: string
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (const b of bytes) out += b.toString(16).padStart(2, "0")
  return out
}

async function computeFileHash(file: File, deps: UploadPipelineDeps): Promise<string> {
  if (deps.digestSha256) return deps.digestSha256(file)
  const globalSubtle = typeof globalThis.crypto === "undefined" ? undefined : globalThis.crypto.subtle
  const subtle = deps.getSubtleCrypto ? deps.getSubtleCrypto() : globalSubtle
  if (!subtle || typeof subtle.digest !== "function") {
    throw new Error(SOURCES_STRINGS.upload.cryptoUnavailable)
  }
  const buf = await file.arrayBuffer()
  const hash = await subtle.digest("SHA-256", buf)
  return bytesToHex(new Uint8Array(hash))
}

const SWALLOW_QUEUE_ERROR = (): void => {
  // Keep serial hash queue alive across per-file errors
}

function createSerialQueue() {
  let chain: Promise<unknown> = Promise.resolve()
  return function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn)
    chain = next.then(SWALLOW_QUEUE_ERROR, SWALLOW_QUEUE_ERROR)
    return next
  }
}

export async function completeUploadWithKey(params: {
  readonly uploadId: string
  readonly idempotencyKey: string
  readonly autoStart?: boolean
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
}): Promise<CompleteUploadResponse> {
  const client = createApiClient({ fetchImpl: params.fetchImpl })
  const res = await client.requestJson<CompleteUploadResponse>(
    `/v1/uploads/${encodeURIComponent(params.uploadId)}/complete`,
    {
      method: "POST",
      idempotencyKey: params.idempotencyKey,
      body: params.autoStart === undefined ? {} : { autoStart: params.autoStart },
      signal: params.signal,
    },
  )
  return res.data
}

function toUploadFailureOutcome(params: {
  readonly filename: string
  readonly meta: UploadStepMeta
  readonly err: unknown
  readonly emit: (update: Omit<UploadFileProgress, "fileIndex" | "filename">) => void
}): UploadFileOutcome {
  const { filename, meta, err, emit } = params
  if (err instanceof ApiClientError && err.status === 409 && err.code === "duplicate") {
    emit({ phase: "duplicate", ...meta, duplicateOfDocumentId: err.duplicateOfDocumentId, problem: err })
    return { filename, status: "duplicate", ...meta, duplicateOfDocumentId: err.duplicateOfDocumentId, problem: err }
  }
  const problem = err instanceof ApiClientError ? err : undefined
  const errorMessage = err instanceof Error ? err.message : "Upload failed"
  emit({ phase: "error", ...meta, problem, errorMessage })
  return { filename, status: "error", ...meta, problem, errorMessage }
}

async function runUploadSteps(params: {
  readonly file: File
  readonly deps: UploadPipelineDeps
  readonly enqueueHash: <T>(fn: () => Promise<T>) => Promise<T>
  readonly meta: UploadStepMeta
  readonly emit: (update: Omit<UploadFileProgress, "fileIndex" | "filename">) => void
}): Promise<UploadFileOutcome> {
  const { file, deps, enqueueHash, meta, emit } = params
  const budget = deps.budget ?? sharedConnectionBudget
  const createXhr = deps.createXhr ?? defaultCreateXhr
  const client = createApiClient({ fetchImpl: deps.fetchImpl })

  emit({ phase: "hashing" })
  meta.sha256 = await enqueueHash(() => computeFileHash(file, deps))
  emit({ phase: "uploading", percent: 0, sha256: meta.sha256 })

  const created = await client.requestJson<CreateUploadResponse>("/v1/uploads", {
    method: "POST",
    body: { filename: file.name, bytes: file.size, sha256: meta.sha256, contentType: file.type || "application/pdf" },
    signal: deps.signal,
  })
  meta.uploadId = created.data.id

  const putLease = await budget.acquirePut(deps.signal)
  try {
    await putContentWithXhr({
      url: created.data.uploadUrl,
      file,
      createXhr,
      signal: deps.signal,
      onPercent: (percent) => {
        emit({ phase: "uploading", percent, sha256: meta.sha256, uploadId: meta.uploadId })
      },
    })
  } finally {
    putLease.release()
  }

  meta.idempotencyKey = createIdempotencyKey()
  emit({ phase: "completing", percent: 100, ...meta })
  const completed = await completeUploadWithKey({
    uploadId: meta.uploadId,
    idempotencyKey: meta.idempotencyKey,
    autoStart: deps.autoStart,
    fetchImpl: deps.fetchImpl,
    signal: deps.signal,
  })
  emit({ phase: "completed", percent: 100, ...meta, jobId: completed.jobId, estimate: completed.estimate })
  return { filename: file.name, status: "completed", ...meta, jobId: completed.jobId, estimate: completed.estimate }
}

async function uploadSingleFile(params: {
  readonly file: File
  readonly fileIndex: number
  readonly deps: UploadPipelineDeps
  readonly enqueueHash: <T>(fn: () => Promise<T>) => Promise<T>
}): Promise<UploadFileOutcome> {
  const { file, fileIndex, deps, enqueueHash } = params
  const meta: UploadStepMeta = {}
  const emit = (update: Omit<UploadFileProgress, "fileIndex" | "filename">): void => {
    deps.onProgress?.({ fileIndex, filename: file.name, ...update })
  }
  try {
    return await runUploadSteps({ file, deps, enqueueHash, meta, emit })
  } catch (err) {
    return toUploadFailureOutcome({ filename: file.name, meta, err, emit })
  }
}

export async function uploadFileBatch(
  files: readonly File[],
  deps: UploadPipelineDeps = {},
): Promise<readonly UploadFileOutcome[]> {
  const enqueueHash = createSerialQueue()
  const settled = await Promise.allSettled(
    files.map((file, fileIndex) => uploadSingleFile({ file, fileIndex, deps, enqueueHash })),
  )
  return settled.map((entry, idx) =>
    entry.status === "fulfilled"
      ? entry.value
      : {
          filename: files[idx]?.name ?? "file",
          status: "error" as const,
          errorMessage: entry.reason instanceof Error ? entry.reason.message : "Upload failed",
        },
  )
}
