import { apiClient, createIdempotencyKey, type ApiClient } from "../api/client"
import type {
  ChatCapabilities,
  ConversationDetail,
  ConversationListResponse,
  ConversationSummary,
  ConversationTurn,
  DeleteConversationResponse,
  DocumentVersionPage,
  StopConversationResponse,
} from "./types"

export interface CreateConversationInput {
  readonly title?: string
  readonly sources: readonly {
    readonly documentId: string
    readonly documentVersionId: string
  }[]
}

export interface AppendTurnRequestInput {
  readonly question: string
  readonly includeSuspect?: boolean
  readonly retryOfTurnId?: string
  readonly expectedDestinationFingerprint?: string
}

export interface PageViewerQuery {
  readonly documentId: string
  readonly documentVersionId: string
  readonly pageNo: number
  readonly spanId?: string
  readonly normStart?: number
  readonly normEnd?: number
  readonly textSha256?: string
}

export async function getChatCapabilities(
  client: ApiClient = apiClient,
  signal?: AbortSignal,
): Promise<ChatCapabilities> {
  const res = await client.requestJson<ChatCapabilities>("/v1/chat/capabilities", { signal })
  return res.data
}

export async function listConversations(
  options: { readonly limit?: number; readonly cursor?: string; readonly signal?: AbortSignal } = {},
  client: ApiClient = apiClient,
): Promise<ConversationListResponse> {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  if (options.cursor) params.set("cursor", options.cursor)
  const qs = params.toString()
  const res = await client.requestJson<ConversationListResponse>(
    qs ? `/v1/conversations?${qs}` : "/v1/conversations",
    { signal: options.signal },
  )
  return res.data
}

export async function getConversation(
  id: string,
  options: { readonly limit?: number; readonly cursor?: string; readonly signal?: AbortSignal } = {},
  client: ApiClient = apiClient,
): Promise<ConversationDetail> {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  if (options.cursor) params.set("cursor", options.cursor)
  const qs = params.toString()
  const base = `/v1/conversations/${encodeURIComponent(id)}`
  const res = await client.requestJson<ConversationDetail>(qs ? `${base}?${qs}` : base, {
    signal: options.signal,
  })
  return res.data
}

const MAX_TURN_PAGES = 25

export async function getConversationFull(
  id: string,
  options: { readonly pageLimit?: number; readonly signal?: AbortSignal } = {},
  client: ApiClient = apiClient,
): Promise<ConversationDetail> {
  const pageLimit = options.pageLimit ?? 100
  let page = await getConversation(id, { limit: pageLimit, signal: options.signal }, client)
  const turns = [...page.turns]
  const seenCursors = new Set<string>()

  for (let i = 1; i < MAX_TURN_PAGES; i += 1) {
    if (!page.turnsPage.hasMore || !page.turnsPage.nextCursor) break
    const cursor = page.turnsPage.nextCursor
    if (seenCursors.has(cursor)) break
    seenCursors.add(cursor)
    page = await getConversation(id, { limit: pageLimit, cursor, signal: options.signal }, client)
    turns.push(...page.turns)
  }

  return {
    ...page,
    turns,
  }
}

export async function createConversation(
  input: CreateConversationInput,
  client: ApiClient = apiClient,
  idempotencyKey = createIdempotencyKey(),
): Promise<ConversationSummary> {
  const res = await client.requestJson<ConversationSummary>("/v1/conversations", {
    method: "POST",
    body: input,
    idempotencyKey,
  })
  return res.data
}

export async function appendConversationTurn(
  conversationId: string,
  input: AppendTurnRequestInput,
  options: { readonly idempotencyKey?: string; readonly client?: ApiClient } = {},
): Promise<ConversationTurn> {
  const client = options.client ?? apiClient
  const res = await client.requestJson<ConversationTurn>(
    `/v1/conversations/${encodeURIComponent(conversationId)}/turns`,
    {
      method: "POST",
      headers: { Accept: "application/json" },
      body: input,
      idempotencyKey: options.idempotencyKey ?? createIdempotencyKey(),
    },
  )
  return res.data
}

export async function stopConversation(
  conversationId: string,
  client: ApiClient = apiClient,
  idempotencyKey = createIdempotencyKey(),
): Promise<StopConversationResponse> {
  const res = await client.requestJson<StopConversationResponse>(
    `/v1/conversations/${encodeURIComponent(conversationId)}/stop`,
    {
      method: "POST",
      idempotencyKey,
    },
  )
  return res.data
}

export async function deleteConversation(
  conversationId: string,
  client: ApiClient = apiClient,
  idempotencyKey = createIdempotencyKey(),
): Promise<DeleteConversationResponse> {
  const res = await client.requestJson<DeleteConversationResponse>(
    `/v1/conversations/${encodeURIComponent(conversationId)}`,
    {
      method: "DELETE",
      idempotencyKey,
    },
  )
  return res.data
}

export async function getDocumentVersionPage(
  query: PageViewerQuery,
  client: ApiClient = apiClient,
  signal?: AbortSignal,
): Promise<DocumentVersionPage> {
  const params = new URLSearchParams()
  if (query.spanId) params.set("spanId", query.spanId)
  if (query.normStart !== undefined) params.set("normStart", String(query.normStart))
  if (query.normEnd !== undefined) params.set("normEnd", String(query.normEnd))
  if (query.textSha256) params.set("textSha256", query.textSha256)
  const qs = params.toString()
  const base = `/v1/documents/${encodeURIComponent(query.documentId)}/versions/${encodeURIComponent(query.documentVersionId)}/pages/${String(query.pageNo)}`
  const res = await client.requestJson<DocumentVersionPage>(qs ? `${base}?${qs}` : base, {
    signal,
  })
  return res.data
}
