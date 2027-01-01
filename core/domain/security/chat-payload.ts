import type { EvidenceItem, EvidencePageSpan } from "../answer/binding"
import type { BoundedConversationContext } from "../chat/context"
import { assertNoTools } from "./prompt-slots"

export const MAX_DISPATCH_CONTEXT_UTF8_BYTES = 2_048

const UTF8_ENCODER = new TextEncoder()
const CONTEXT_DOC_RE = /<doc id="conversation_context">[\s\S]*?<\/doc>/g

const FORBIDDEN_TEXT_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "inline image or PDF data URI", pattern: /data:(?:image\/|application\/pdf)/i },
  { label: "raw PDF binary payload", pattern: /%PDF-\d\.\d/ },
  { label: "local crop or asset URL", pattern: /"cropUrl"\s*:|\/v1\/items\/[^/\s"]+\/crop|\/v1\/assets\//i },
  { label: "raw draft HTML markup", pattern: /<(?:script|iframe|html|body|img)\b/i },
  { label: "raw draft field leak", pattern: /"rawDraft"\s*:/i },
]

export class ChatPayloadPolicyError extends Error {
  readonly code = "chat_payload_policy"

  constructor(message: string) {
    super(message)
    this.name = "ChatPayloadPolicyError"
  }
}

export interface ChatEvidenceProjection {
  readonly itemVersionId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly kind?: "chart" | "table"
  readonly title: string
  readonly documentEntities: readonly string[]
  readonly values: EvidenceItem["values"]
}

export function projectEvidenceForChat(item: EvidenceItem): ChatEvidenceProjection {
  return {
    itemVersionId: item.itemVersionId,
    documentId: item.documentId,
    documentVersionId: item.documentVersionId,
    ...(item.kind ? { kind: item.kind } : {}),
    title: item.title,
    documentEntities: item.documentEntities,
    values: item.values,
  }
}

export interface ChatPageSpanProjection {
  readonly spanId: string
  readonly documentId: string
  readonly documentVersionId: string
  readonly documentTitle: string
  readonly editionPeriod: string | null
  readonly pageNo: number
  readonly textSha256: string
  readonly normStart: number
  readonly normEnd: number
  readonly text: string
}

export function projectPageSpanForChat(span: EvidencePageSpan): ChatPageSpanProjection {
  return {
    spanId: span.spanId,
    documentId: span.documentId,
    documentVersionId: span.documentVersionId,
    documentTitle: span.documentTitle,
    editionPeriod: span.editionPeriod,
    pageNo: span.pageNo,
    textSha256: span.textSha256,
    normStart: span.normStart,
    normEnd: span.normEnd,
    text: span.text,
  }
}

export interface ChatContextProjection {
  readonly priorContextNotEvidence: true
  readonly exchanges: readonly { readonly seq: number; readonly question: string; readonly answer: string }[]
}

export function projectContextForChat(context: BoundedConversationContext): ChatContextProjection {
  return {
    priorContextNotEvidence: true,
    exchanges: context.exchanges.map((ex) => ({
      seq: ex.seq,
      question: ex.question,
      answer: ex.answerText,
    })),
  }
}

function escapePromptData(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function serializedContextDocUtf8Bytes(exchanges: BoundedConversationContext["exchanges"]): number {
  const payload = JSON.stringify({
    priorContextNotEvidence: true,
    exchanges: exchanges.map((ex) => ({ seq: ex.seq, question: ex.question, answer: ex.answerText })),
  })
  const framed = `<doc id="conversation_context">${escapePromptData(payload)}</doc>`
  return UTF8_ENCODER.encode(framed).byteLength
}

/**
 * Dispatch-boundary conservative UTF-8 byte cap for serialized, XML-escaped conversation context.
 * Drops oldest complete exchanges until the full framed `<doc id="conversation_context">...</doc>` fits.
 */
export function boundSerializedContextForDispatch(
  context: BoundedConversationContext,
  maxUtf8Bytes: number = MAX_DISPATCH_CONTEXT_UTF8_BYTES,
): BoundedConversationContext {
  const limit = Math.max(0, maxUtf8Bytes)
  let remaining = context.exchanges
  let dropped = 0
  while (remaining.length > 0 && serializedContextDocUtf8Bytes(remaining) > limit) {
    remaining = remaining.slice(1)
    dropped += 1
  }
  if (dropped === 0) return context
  return {
    exchanges: remaining,
    totalTokens: remaining.reduce((sum, ex) => sum + ex.estimatedTokens, 0),
    truncated: true,
    droppedExchanges: context.droppedExchanges + dropped,
  }
}

function assertContextDocByteBudget(text: string, maxContextUtf8Bytes: number): void {
  for (const match of text.matchAll(CONTEXT_DOC_RE)) {
    const bytes = UTF8_ENCODER.encode(match[0]).byteLength
    if (bytes > maxContextUtf8Bytes) {
      throw new ChatPayloadPolicyError(
        `Chat payload rejected: serialized conversation context exceeds ${String(maxContextUtf8Bytes)} UTF-8 bytes`,
      )
    }
  }
}

function assertSafeText(
  text: string,
  opts: { readonly forbiddenSecrets: readonly string[]; readonly maxContextUtf8Bytes: number },
): void {
  for (const rule of FORBIDDEN_TEXT_PATTERNS) {
    if (rule.pattern.test(text)) {
      throw new ChatPayloadPolicyError(`Chat payload rejected: ${rule.label} is not allowed`)
    }
  }
  assertContextDocByteBudget(text, opts.maxContextUtf8Bytes)
  for (const secret of opts.forbiddenSecrets) {
    if (secret.length > 0 && text.includes(secret)) {
      throw new ChatPayloadPolicyError("Chat payload rejected: credential detected")
    }
  }
}

function assertSafeContent(
  content: unknown,
  opts: { readonly forbiddenSecrets: readonly string[]; readonly maxContextUtf8Bytes: number },
): void {
  if (typeof content === "string") {
    assertSafeText(content, opts)
    return
  }
  if (!Array.isArray(content)) {
    throw new ChatPayloadPolicyError("Chat payload rejected: unsupported message content")
  }
  for (const part of content) {
    const rec = part && typeof part === "object" ? (part as Record<string, unknown>) : null
    if (rec?.type !== "text" || typeof rec.text !== "string") {
      throw new ChatPayloadPolicyError("Chat payload rejected: only text content parts are allowed")
    }
    assertSafeText(rec.text, opts)
  }
}

export function assertSafeChatPayload(
  payload: unknown,
  options?: { readonly forbiddenSecrets?: readonly string[]; readonly maxContextUtf8Bytes?: number },
): void {
  const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null
  if (rec?.kind !== "chat" || !Array.isArray(rec.messages)) {
    throw new ChatPayloadPolicyError("Chat payload rejected: invalid chat payload structure")
  }
  try {
    assertNoTools(rec)
  } catch {
    throw new ChatPayloadPolicyError("Chat payload rejected: model tools are forbidden")
  }
  const opts = {
    forbiddenSecrets: options?.forbiddenSecrets ?? [],
    maxContextUtf8Bytes: options?.maxContextUtf8Bytes ?? MAX_DISPATCH_CONTEXT_UTF8_BYTES,
  }
  for (const msg of rec.messages) {
    const msgRec = msg && typeof msg === "object" ? (msg as Record<string, unknown>) : null
    if (!msgRec) throw new ChatPayloadPolicyError("Chat payload rejected: invalid message entry")
    assertSafeContent(msgRec.content, opts)
  }
}
