import { type CursorSigner, decodeCursor, encodeCursor, InvalidCursorError } from "../../domain/search/cursor"

export interface ListOptions {
  limit?: number
  cursor?: string
}

export function pageWindow(options: ListOptions, subject: string, signer: CursorSigner) {
  const limit = options.limit ?? 24
  const after = options.cursor ? decodeCursor(options.cursor, signer) : { subject, at: "", id: "" }
  if (after.subject !== subject || typeof after.at !== "string" || typeof after.id !== "string") {
    throw new InvalidCursorError()
  }
  return {
    params: [after.at, after.id, limit + 1] as const,
    result<T extends { id: string; createdAt: string }>(rows: T[]) {
      const data = rows.slice(0, limit)
      const hasMore = rows.length > limit
      const last = data[data.length - 1]
      const nextCursor = hasMore ? encodeCursor({ subject, at: last.createdAt, id: last.id }, signer) : null
      return { data, page: { hasMore, nextCursor } }
    },
  }
}
