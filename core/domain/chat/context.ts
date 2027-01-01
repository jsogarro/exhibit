import type { ClarificationReason } from "../answer/binding"

export const MAX_PRIOR_EXCHANGES = 3
export const MAX_CONTEXT_TOKENS = 2_048

export interface PendingClarificationContext {
  readonly reason: ClarificationReason
  readonly candidates: readonly string[]
}

export interface PriorExchangeInput {
  readonly turnId: string
  readonly seq: number
  readonly question: string
  readonly answerText: string
  readonly entities: readonly string[]
  readonly periods: readonly string[]
  readonly pendingClarification?: PendingClarificationContext
}

export interface BoundedExchange {
  readonly turnId: string
  readonly seq: number
  readonly question: string
  readonly answerText: string
  readonly entities: readonly string[]
  readonly periods: readonly string[]
  readonly estimatedTokens: number
  readonly pendingClarification?: PendingClarificationContext
}

export interface BoundedConversationContext {
  readonly exchanges: readonly BoundedExchange[]
  readonly totalTokens: number
  readonly truncated: boolean
  readonly droppedExchanges: number
}

export function estimateContextTokens(text: string): number {
  if (text.length === 0) return 0
  return Math.ceil(text.length / 4)
}

function serializeExchangeForBudget(ex: { readonly seq: number; readonly question: string; readonly answerText: string }): string {
  return JSON.stringify({ seq: ex.seq, question: ex.question, answer: ex.answerText })
}

function serializeContextEnvelope(exchanges: readonly { readonly seq: number; readonly question: string; readonly answerText: string }[]): string {
  return JSON.stringify({
    priorContextNotEvidence: true,
    exchanges: exchanges.map((e) => ({ seq: e.seq, question: e.question, answer: e.answerText })),
  })
}

function truncateToCharBudget(text: string, maxChars: number): string {
  if (maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  if (maxChars <= 3) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - 3).trimEnd()}...`
}

function fitSingleExchangeToBudget(candidate: PriorExchangeInput, maxTokens: number): BoundedExchange | null {
  const emptyTokens = estimateContextTokens(
    serializeContextEnvelope([{ seq: candidate.seq, question: "", answerText: "" }]),
  )
  const remainingTokens = maxTokens - emptyTokens
  if (remainingTokens <= 4) return null
  const charBudget = Math.max(0, remainingTokens * 4 - 16)
  const qBudget = Math.min(candidate.question.length, Math.max(32, Math.floor(charBudget * 0.35)))
  const aBudget = Math.max(0, charBudget - qBudget)
  const question = truncateToCharBudget(candidate.question, qBudget)
  let answerText = truncateToCharBudget(candidate.answerText, aBudget)

  // Shrink slightly if JSON escaping pushed serialized token count over maxTokens
  while (
    answerText.length > 0 &&
    estimateContextTokens(serializeContextEnvelope([{ seq: candidate.seq, question, answerText }])) > maxTokens
  ) {
    answerText = truncateToCharBudget(answerText, Math.max(0, answerText.length - 32))
  }
  if (estimateContextTokens(serializeContextEnvelope([{ seq: candidate.seq, question, answerText }])) > maxTokens) {
    return null
  }
  return {
    ...candidate,
    question,
    answerText,
    estimatedTokens: estimateContextTokens(serializeExchangeForBudget({ seq: candidate.seq, question, answerText })),
  }
}

export function emptyConversationContext(): BoundedConversationContext {
  return { exchanges: [], totalTokens: 0, truncated: false, droppedExchanges: 0 }
}

export function selectBoundedExchanges(
  candidates: readonly PriorExchangeInput[],
  limits?: { readonly maxExchanges?: number; readonly maxTokens?: number },
): BoundedConversationContext {
  const maxExchanges = Math.max(0, limits?.maxExchanges ?? MAX_PRIOR_EXCHANGES)
  const maxTokens = Math.max(0, limits?.maxTokens ?? MAX_CONTEXT_TOKENS)
  if (candidates.length === 0 || maxExchanges === 0 || maxTokens === 0) {
    return { exchanges: [], totalTokens: 0, truncated: candidates.length > 0, droppedExchanges: candidates.length }
  }

  const newestFirst = [...candidates].toSorted((a, b) => b.seq - a.seq)
  const window = newestFirst.slice(0, maxExchanges)
  let droppedExchanges = newestFirst.length - window.length
  let truncated = droppedExchanges > 0
  const chosen: BoundedExchange[] = []

  for (const item of window) {
    const tentative = [item, ...chosen]
    const tokens = estimateContextTokens(serializeContextEnvelope(tentative))
    if (tokens <= maxTokens) {
      chosen.unshift({
        ...item,
        estimatedTokens: estimateContextTokens(serializeExchangeForBudget(item)),
      })
      continue
    }
    if (chosen.length === 0) {
      const fitted = fitSingleExchangeToBudget(item, maxTokens)
      if (fitted) {
        chosen.push(fitted)
        truncated = true
        continue
      }
    }
    droppedExchanges += 1
    truncated = true
  }

  const totalTokens = chosen.length === 0 ? 0 : estimateContextTokens(serializeContextEnvelope(chosen))
  return { exchanges: chosen, totalTokens, truncated, droppedExchanges }
}
