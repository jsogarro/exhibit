import { apiClient, type ApiClient } from "../api/client"
import type { DocumentSummary } from "../documents/api"

export interface DocumentVersionSummary {
  readonly id: string
  readonly documentId: string
  readonly versionNo: number
  readonly state: string
  readonly pageCount: number | null
  readonly sizeBytes: number
  readonly createdAt: string
  readonly publishedAt: string | null
}

export interface FolderSourceView {
  readonly id: string
  readonly kind: "upload" | "local_folder" | "s3_prefix"
  readonly name: string
  readonly configJson: string
  readonly state: "active" | "paused" | "error"
  readonly lastSyncAt: string | null
  readonly lastError: string | null
  readonly createdAt: string
}

export interface JobSummaryView {
  readonly id: string
  readonly type: string
  readonly state: "queued" | "leased" | "succeeded" | "failed" | "dead" | "canceled"
  readonly progress: unknown
  readonly error: unknown
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt: string | null
}

export interface JobActionResult {
  readonly documentId: string
  readonly versionId: string
  readonly jobId: string
  readonly state: string
}

export async function listDocuments(client: ApiClient = apiClient): Promise<readonly DocumentSummary[]> {
  const res = await client.requestJson<{ readonly data: readonly DocumentSummary[] }>("/v1/documents?limit=100")
  return res.data.data
}

export async function listDocumentVersions(
  documentId: string,
  client: ApiClient = apiClient,
): Promise<readonly DocumentVersionSummary[]> {
  const res = await client.requestJson<{ readonly data: readonly DocumentVersionSummary[] }>(
    `/v1/documents/${encodeURIComponent(documentId)}/versions`,
  )
  return res.data.data
}

export async function startDocumentVersion(
  documentId: string,
  versionId: string,
  client: ApiClient = apiClient,
): Promise<JobActionResult> {
  const res = await client.requestJson<JobActionResult>(
    `/v1/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(versionId)}/start`,
    { method: "POST" },
  )
  return res.data
}

export async function retryDocumentVersion(
  params: {
    readonly documentId: string
    readonly versionId: string
    readonly pages?: readonly number[]
  },
  client: ApiClient = apiClient,
): Promise<JobActionResult> {
  const res = await client.requestJson<JobActionResult>(
    `/v1/documents/${encodeURIComponent(params.documentId)}/versions/${encodeURIComponent(params.versionId)}/retry`,
    { method: "POST", body: params.pages && params.pages.length > 0 ? { pages: params.pages } : {} },
  )
  return res.data
}

export async function cancelDocumentVersion(
  documentId: string,
  versionId: string,
  client: ApiClient = apiClient,
): Promise<{ readonly canceledJobs: number; readonly state: string }> {
  const res = await client.requestJson<{ readonly canceledJobs: number; readonly state: string }>(
    `/v1/documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(versionId)}/cancel`,
    { method: "POST" },
  )
  return res.data
}

export async function reapproveDocumentVersion(
  params: {
    readonly documentId: string
    readonly versionId: string
    readonly budgetMicros: number
  },
  client: ApiClient = apiClient,
): Promise<JobActionResult> {
  const res = await client.requestJson<JobActionResult>(
    `/v1/documents/${encodeURIComponent(params.documentId)}/versions/${encodeURIComponent(params.versionId)}/reapprove`,
    { method: "POST", body: { budgetMicros: params.budgetMicros } },
  )
  return res.data
}

export async function listFolderSources(client: ApiClient = apiClient): Promise<readonly FolderSourceView[]> {
  const res = await client.requestJson<{ readonly data: readonly FolderSourceView[] }>("/v1/sources")
  return res.data.data
}

export async function createFolderSource(
  input: { readonly name: string; readonly rootPath: string },
  client: ApiClient = apiClient,
): Promise<FolderSourceView> {
  const res = await client.requestJson<FolderSourceView>("/v1/sources", {
    method: "POST",
    body: { kind: "local_folder", name: input.name, rootPath: input.rootPath },
  })
  return res.data
}

export async function deleteFolderSource(sourceId: string, client: ApiClient = apiClient): Promise<void> {
  await client.requestJson(`/v1/sources/${encodeURIComponent(sourceId)}`, { method: "DELETE" })
}

export async function syncFolderSource(
  sourceId: string,
  client: ApiClient = apiClient,
): Promise<{ readonly sourceId: string; readonly jobId: string }> {
  const res = await client.requestJson<{ readonly sourceId: string; readonly jobId: string }>(
    `/v1/sources/${encodeURIComponent(sourceId)}/sync`,
    { method: "POST", body: {} },
  )
  return res.data
}

export async function listRecentJobs(client: ApiClient = apiClient): Promise<readonly JobSummaryView[]> {
  const res = await client.requestJson<{ readonly data: readonly JobSummaryView[] }>("/v1/jobs?limit=100")
  return res.data.data
}

export async function fetchJob(jobId: string, client: ApiClient = apiClient): Promise<JobSummaryView> {
  const res = await client.requestJson<JobSummaryView>(`/v1/jobs/${encodeURIComponent(jobId)}`)
  return res.data
}
