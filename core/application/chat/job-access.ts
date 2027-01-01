import type { SqlDbLike } from "../deletion/types"
import type { Principal } from "../local/principal"

function principalUserId(principal: Principal): string | null {
  if (principal.kind === "share") return null
  if (principal.kind === "system") return principal.actAs.userId
  return principal.userId
}

function payloadHasConversationId(payloadJson: string): boolean {
  try {
    const parsed = JSON.parse(payloadJson) as { readonly conversationId?: unknown } | null
    return typeof parsed?.conversationId === "string" && parsed.conversationId.length > 0
  } catch (err) {
    if (err instanceof SyntaxError) return false
    throw err
  }
}

export function canAccessJobInDb(
  db: SqlDbLike,
  params: {
    readonly workspaceId: string
    readonly principal: Principal
    readonly jobId: string
    readonly jobType: string
    readonly payloadJson: string
  },
): boolean {
  const { workspaceId, principal, jobId, jobType, payloadJson } = params
  if (jobType !== "ask.run") return true
  const turn = db
    .prepare("select owner_id from conversation_turn where workspace_id = ? and job_id = ?")
    .get(workspaceId, jobId) as { readonly owner_id: string } | undefined
  if (turn) {
    const uid = principalUserId(principal)
    return uid !== null && uid === turn.owner_id
  }
  return !payloadHasConversationId(payloadJson)
}
