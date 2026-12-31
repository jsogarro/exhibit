import { apiClient, type ApiClient } from "../api/client"
import type { DocumentEstimateLike } from "../sources/status-line"

export interface DocumentSummary {
  readonly id: string
  readonly sourceId: string
  readonly locator: string
  readonly title: string | null
  readonly publisherId: string | null
  readonly publisherName: string | null
  readonly seriesId: string | null
  readonly seriesName: string | null
  readonly editionId: string | null
  readonly editionLabel: string | null
  readonly editionPeriod: string | null
  readonly publishedVersionId: string | null
  readonly itemCount: number
  readonly displayState: string
  readonly estimate: DocumentEstimateLike | null
  readonly createdAt: string
  readonly deletedAt: string | null
  readonly purgeAt: string | null
}

export interface DocumentPatchInput {
  readonly title?: string
  readonly publisherId?: string | null
  readonly seriesId?: string | null
  readonly editionId?: string | null
}

export interface TrashDocumentResponse {
  readonly documentId: string
  readonly deletedAt: string
  readonly purgeAt: string
  readonly purgeJobId: string | null
}

export interface RestoreDocumentResponse {
  readonly documentId: string
  readonly publishedVersionId: string | null
  readonly enqueuedJobIds: readonly string[]
}

export interface TaxonomyOption {
  readonly id: string
  readonly label: string
}

export interface DocumentTaxonomyOptions {
  readonly publishers: readonly TaxonomyOption[]
  readonly series: readonly TaxonomyOption[]
  readonly editions: readonly TaxonomyOption[]
}

function toSortedOptions(map: Map<string, string>): TaxonomyOption[] {
  return Array.from(map.entries())
    .map(([id, label]) => ({ id, label }))
    .toSorted((a, b) => a.label.localeCompare(b.label))
}

export function extractTaxonomyOptions(docs: readonly DocumentSummary[]): DocumentTaxonomyOptions {
  const pubMap = new Map<string, string>()
  const seriesMap = new Map<string, string>()
  const editionMap = new Map<string, string>()

  for (const doc of docs) {
    if (doc.publisherId && doc.publisherName) pubMap.set(doc.publisherId, doc.publisherName)
    if (doc.seriesId && doc.seriesName) seriesMap.set(doc.seriesId, doc.seriesName)
    if (doc.editionId && doc.editionLabel) editionMap.set(doc.editionId, doc.editionLabel)
  }

  return {
    publishers: toSortedOptions(pubMap),
    series: toSortedOptions(seriesMap),
    editions: toSortedOptions(editionMap),
  }
}

export async function fetchDocumentWithEtag(
  documentId: string,
  client: ApiClient = apiClient,
): Promise<{ readonly document: DocumentSummary; readonly etag: string | null }> {
  const res = await client.requestJson<DocumentSummary>(`/v1/documents/${encodeURIComponent(documentId)}`)
  return { document: res.data, etag: res.etag }
}

export async function listLibraryDocuments(
  options: { readonly trash?: boolean } = {},
  client: ApiClient = apiClient,
): Promise<readonly DocumentSummary[]> {
  const url = options.trash ? "/v1/library?trash=true" : "/v1/library"
  const res = await client.requestJson<{ readonly data: readonly DocumentSummary[] }>(url)
  return res.data.data
}

export async function fetchLibraryTaxonomy(
  client: ApiClient = apiClient,
): Promise<DocumentTaxonomyOptions> {
  return extractTaxonomyOptions(await listLibraryDocuments({}, client))
}

export async function patchDocumentDetails(
  params: {
    readonly documentId: string
    readonly patch: DocumentPatchInput
    readonly etag: string
  },
  client: ApiClient = apiClient,
): Promise<{ readonly document: DocumentSummary; readonly etag: string | null }> {
  const res = await client.requestJson<DocumentSummary>(
    `/v1/documents/${encodeURIComponent(params.documentId)}`,
    { method: "PATCH", ifMatch: params.etag, body: params.patch },
  )
  return { document: res.data, etag: res.etag }
}

export async function trashDocument(
  documentId: string,
  client: ApiClient = apiClient,
): Promise<TrashDocumentResponse> {
  const res = await client.requestJson<TrashDocumentResponse>(
    `/v1/documents/${encodeURIComponent(documentId)}`,
    { method: "DELETE" },
  )
  return res.data
}

export async function restoreDocument(
  documentId: string,
  client: ApiClient = apiClient,
): Promise<RestoreDocumentResponse> {
  const res = await client.requestJson<RestoreDocumentResponse>(
    `/v1/documents/${encodeURIComponent(documentId)}:restore`,
    { method: "POST" },
  )
  return res.data
}
