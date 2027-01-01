import type { Id } from "../../domain/ids"
import type { CatalogStore, WorkspaceScope } from "../ports/catalog"
import type { JobRow } from "../ports/jobs"
import { type Principal, toWorkspaceScope } from "./principal"

export interface JobView {
  readonly id: Id<"job">
  readonly type: string
  readonly state: "queued" | "leased" | "succeeded" | "failed" | "dead" | "canceled"
  readonly attempts: number
  readonly maxAttempts: number
  readonly cancelRequestedAt: string | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly finishedAt: string | null
  readonly progress: unknown
  readonly error: unknown
}

export interface JobEventView {
  readonly seq: number
  readonly at: string
  readonly stage: string
  readonly detailJson: string
}

export interface JobListResult {
  readonly data: readonly JobView[]
  readonly page: {
    readonly nextCursor: string | null
    readonly hasMore: boolean
  }
}

export interface JobCancelResult {
  readonly status: "canceled" | "not_found" | "conflict"
  readonly job?: JobView
}

export interface JobService {
  readonly list: (
    principal: Principal,
    opts: { readonly cursor?: string; readonly limit: number },
  ) => Promise<JobListResult>
  readonly get: (principal: Principal, id: Id<"job">) => Promise<JobView | null>
  readonly cancel: (
    principal: Principal,
    id: Id<"job">,
    ctx: { readonly requestId: string },
  ) => Promise<JobCancelResult>
  readonly events: (
    principal: Principal,
    id: Id<"job">,
    afterSeq: number,
  ) => Promise<readonly JobEventView[] | null>
}

export function toJobView(row: JobRow): JobView {
  return {
    id: row.id,
    type: row.type,
    state: row.state,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    cancelRequestedAt: row.cancelRequestedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    finishedAt: row.finishedAt,
    progress: row.progressJson ? (JSON.parse(row.progressJson) as unknown) : null,
    error: row.errorJson ? (JSON.parse(row.errorJson) as unknown) : null,
  }
}

export function encodeJobCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, i: id }), "utf8").toString("base64url")
}

export function decodeJobCursor(cursor: string): { readonly createdAt: string; readonly id: string } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return null
  }
  const raw = Buffer.from(cursor, "base64url").toString("utf8")
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    if (err instanceof SyntaxError) {
      return null
    }
    throw err
  }
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "c" in parsed &&
    "i" in parsed &&
    typeof parsed.c === "string" &&
    typeof parsed.i === "string" &&
    parsed.c.length > 0 &&
    parsed.i.length > 0
  ) {
    return { createdAt: parsed.c, id: parsed.i }
  }
  return null
}

export function createJobReaderService(params: {
  readonly catalog: CatalogStore
  readonly canAccessJob?: (principal: Principal, job: JobRow) => boolean
  readonly readEvents: (input: {
    readonly principal: Principal
    readonly scope: WorkspaceScope
    readonly id: Id<"job">
    readonly afterSeq: number
  }) => Promise<readonly JobEventView[] | null>
}): Omit<JobService, "cancel"> {
  const { catalog, canAccessJob, readEvents } = params

  return {
    async list(principal: Principal, opts: { readonly cursor?: string; readonly limit: number }): Promise<JobListResult> {
      const scope = toWorkspaceScope(principal, "jobs-list")
      const decoded = opts.cursor ? decodeJobCursor(opts.cursor) : null
      if (opts.cursor && !decoded) {
        throw Object.assign(new Error("Invalid cursor"), { code: "invalid_cursor" })
      }
      const all = await catalog.read.jobs.list(scope)
      const visible = canAccessJob ? all.filter((j) => canAccessJob(principal, j)) : all
      const filtered = decoded
        ? visible.filter((j) => j.createdAt < decoded.createdAt || (j.createdAt === decoded.createdAt && j.id < decoded.id))
        : visible
      const hasMore = filtered.length > opts.limit
      const slice = hasMore ? filtered.slice(0, opts.limit) : filtered
      const last = slice.at(-1)
      return {
        data: slice.map(toJobView),
        page: {
          nextCursor: hasMore && last ? encodeJobCursor(last.createdAt, last.id) : null,
          hasMore,
        },
      }
    },

    async get(principal: Principal, id: Id<"job">): Promise<JobView | null> {
      const row = await catalog.read.jobs.get(toWorkspaceScope(principal, "jobs-get"), id)
      if (!row || (canAccessJob && !canAccessJob(principal, row))) return null
      return toJobView(row)
    },

    events: (principal, id, afterSeq) => readEvents({ principal, scope: toWorkspaceScope(principal, "jobs-events"), id, afterSeq }),
  }
}
