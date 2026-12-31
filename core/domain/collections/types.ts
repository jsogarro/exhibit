export const memberKinds = ["item", "report", "dashboard", "family"] as const
export type MemberKind = typeof memberKinds[number]
export const commentTargets = [
  "item",
  "dashboard",
  "dashboard_tile",
  "report",
  "collection",
  "series_lineage",
  "ask",
] as const
export type CommentTarget = typeof commentTargets[number]

export interface Entry {
  id: string
  memberType: MemberKind
  memberId: string | null
  itemVersionId: string | null
  position: number
  title: string | null
  page: number | null
  state: "available" | "pruned" | "in trash" | "removed"
}

export interface CommentInput {
  targetType: CommentTarget
  targetId: string
  itemVersionId?: string
  anchor?: { x: number; y: number; page?: number }
  body: string
}
