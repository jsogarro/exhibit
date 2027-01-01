import { ApiClientError, createIdempotencyKey, type ApiClient, type ParsedProblem } from "../api/client"
import { createOfflineProblem } from "../api/problem"
import type { DocumentSummary } from "../documents/api"
import { appendConversationTurn, createConversation } from "./api"
import type { ConversationDetail, ConversationSummary } from "./types"
import { writeThreadUrl } from "./useChatUrl"

export interface PendingTurnSubmit {
  readonly scopeKey: string
  readonly intentKey: string
  readonly createKey: string
  readonly turnKey: string
  readonly priorTurnIds: readonly string[]
  readonly createdThreadId: string | null
}

interface PendingMatchInput {
  readonly activeThreadId: string | null
  readonly selectedDocIds: readonly string[]
  readonly text: string
  readonly retryOfTurnId?: string
  readonly fingerprint: string
  readonly priorTurnIds: readonly string[]
}

function buildScopeKey(activeThreadId: string | null, selectedDocIds: readonly string[]): string {
  return activeThreadId ?? [...selectedDocIds].toSorted().join(",")
}

function buildIntentKey(input: Pick<PendingMatchInput, "text" | "retryOfTurnId" | "fingerprint">): string {
  return JSON.stringify([input.text, input.retryOfTurnId ?? "", input.fingerprint])
}

function isSamePendingSubmit(
  current: PendingTurnSubmit,
  input: { readonly activeThreadId: string | null; readonly scopeKey: string; readonly intentKey: string },
): boolean {
  if (current.intentKey !== input.intentKey) return false
  if (current.createdThreadId && input.activeThreadId === current.createdThreadId) return true
  return current.scopeKey === input.scopeKey
}

export function resolvePendingSubmit(
  current: PendingTurnSubmit | null,
  input: PendingMatchInput,
): PendingTurnSubmit {
  const scopeKey = buildScopeKey(input.activeThreadId, input.selectedDocIds)
  const intentKey = buildIntentKey(input)
  if (current && isSamePendingSubmit(current, { activeThreadId: input.activeThreadId, scopeKey, intentKey })) {
    return current
  }
  return {
    scopeKey,
    intentKey,
    createKey: createIdempotencyKey(),
    turnKey: createIdempotencyKey(),
    priorTurnIds: input.priorTurnIds,
    createdThreadId: null,
  }
}

export function isUncertainTransportError(err: unknown): boolean {
  if (err instanceof ApiClientError) {
    return err.code === "offline" || err.status === 0 || err.status >= 500
  }
  return true
}

export function toSafeSubmitProblem(err: unknown): ParsedProblem {
  if (err instanceof ApiClientError) return err
  return createOfflineProblem(err instanceof Error ? err.message : "Network error")
}

function buildSourcesPayload(docs: readonly DocumentSummary[], selectedDocIds: readonly string[]) {
  return docs.flatMap((d) =>
    selectedDocIds.includes(d.id) && d.publishedVersionId
      ? [{ documentId: d.id, documentVersionId: d.publishedVersionId }]
      : [],
  )
}

export interface ExecuteTurnSubmitParams {
  readonly client: ApiClient
  readonly text: string
  readonly retryOfTurnId?: string
  readonly activeThread: ConversationDetail | null
  readonly publishedDocs: readonly DocumentSummary[]
  readonly selectedDocIds: readonly string[]
  readonly fingerprint: string
  readonly currentPending: PendingTurnSubmit | null
  readonly setPending: (next: PendingTurnSubmit | null) => void
  readonly onCreated: (created: ConversationSummary) => void
  readonly setDraft: (next: string) => void
  readonly setProblem: (problem: ParsedProblem | null) => void
  readonly loadThread: (id: string, mode: "push" | "replace" | "none") => Promise<ConversationDetail | null>
  readonly refreshCapabilities: () => Promise<void>
}

async function resolveOrCreateThread(
  params: ExecuteTurnSubmitParams,
  entry: PendingTurnSubmit,
): Promise<string | null> {
  const existingId = params.activeThread?.id ?? entry.createdThreadId
  if (existingId) return existingId
  const sources = buildSourcesPayload(params.publishedDocs, params.selectedDocIds)
  if (sources.length === 0) {
    params.setPending(null)
    return null
  }
  const created = await createConversation(
    { title: params.text.slice(0, 120), sources },
    params.client,
    entry.createKey,
  )
  params.setPending({ ...entry, createdThreadId: created.id })
  params.onCreated(created)
  writeThreadUrl(created.id, "push")
  return created.id
}

function hasMatchingAcceptedTurn(
  reloaded: ConversationDetail | null,
  ctx: {
    readonly targetId: string
    readonly text: string
    readonly retryOfTurnId?: string
    readonly priorTurnIds: readonly string[]
  },
): boolean {
  if (reloaded?.id !== ctx.targetId) return false
  const seen = new Set(ctx.priorTurnIds)
  const expectedRetry = ctx.retryOfTurnId ?? null
  return reloaded.turns.some(
    (turn) =>
      !seen.has(turn.id) &&
      turn.question.trim() === ctx.text &&
      (turn.retryOfTurnId ?? null) === expectedRetry,
  )
}

async function tryReconcileAcceptedTurn(
  params: ExecuteTurnSubmitParams,
  ctx: { readonly entry: PendingTurnSubmit; readonly targetId: string | null },
): Promise<boolean> {
  if (!ctx.targetId) return false
  const reloaded = await params.loadThread(ctx.targetId, "none")
  const matched = hasMatchingAcceptedTurn(reloaded, {
    targetId: ctx.targetId,
    text: params.text,
    retryOfTurnId: params.retryOfTurnId,
    priorTurnIds: ctx.entry.priorTurnIds,
  })
  if (!matched) return false
  params.setPending(null)
  if (!params.retryOfTurnId) params.setDraft("")
  params.setProblem(null)
  return true
}

async function handleTurnSubmitFailure(
  params: ExecuteTurnSubmitParams,
  ctx: { readonly err: unknown; readonly entry: PendingTurnSubmit; readonly targetId: string | null },
): Promise<void> {
  const problem = toSafeSubmitProblem(ctx.err)
  if (!isUncertainTransportError(ctx.err)) {
    params.setPending(null)
    params.setProblem(problem)
    if (ctx.err instanceof ApiClientError && ctx.err.status === 409) {
      void params.refreshCapabilities()
    }
    return
  }
  if (await tryReconcileAcceptedTurn(params, { entry: ctx.entry, targetId: ctx.targetId })) return
  params.setProblem(problem)
}

export async function executeTurnSubmit(params: ExecuteTurnSubmitParams): Promise<void> {
  const entry = resolvePendingSubmit(params.currentPending, {
    activeThreadId: params.activeThread?.id ?? null,
    selectedDocIds: params.selectedDocIds,
    text: params.text,
    retryOfTurnId: params.retryOfTurnId,
    fingerprint: params.fingerprint,
    priorTurnIds: params.activeThread?.turns.map((t) => t.id) ?? [],
  })
  params.setPending(entry)

  let targetId: string | null = params.activeThread?.id ?? entry.createdThreadId
  try {
    targetId = await resolveOrCreateThread(params, entry)
    if (!targetId) return
    await appendConversationTurn(
      targetId,
      {
        question: params.text,
        ...(params.retryOfTurnId ? { retryOfTurnId: params.retryOfTurnId } : {}),
        expectedDestinationFingerprint: params.fingerprint,
      },
      { idempotencyKey: entry.turnKey, client: params.client },
    )
    params.setPending(null)
    if (!params.retryOfTurnId) params.setDraft("")
    await params.loadThread(targetId, "none")
  } catch (err) {
    await handleTurnSubmitFailure(params, { err, entry, targetId })
  }
}
