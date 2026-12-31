import { createHash } from "node:crypto"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import type { SqlDbLike, SqlWriterLike } from "../deletion/types"
import { type Principal, toWorkspaceScope } from "../local/principal"
import type { UsageLimitMode, UsageLimitPeriod, UsageLimitScope } from "./caps"
import { readUsageReport, type UsageReport, type UsageReportOptions } from "./report"

export interface UsageLimitEntry {
  readonly scope: UsageLimitScope
  readonly scopeId: string
  readonly period: UsageLimitPeriod
  readonly limitMicros: number
  readonly mode: UsageLimitMode
}

export interface UsageLimitsSnapshot {
  readonly data: readonly UsageLimitEntry[]
  readonly etag: string
}

export type ReplaceUsageLimitsOutcome =
  | { readonly status: "precondition_required" }
  | { readonly status: "precondition_failed" }
  | { readonly status: "updated"; readonly data: readonly UsageLimitEntry[]; readonly etag: string }

export interface UsageService {
  readonly getReport: (principal: Principal, options?: UsageReportOptions) => Promise<UsageReport>
  readonly listLimits: (principal: Principal) => Promise<UsageLimitsSnapshot>
  readonly replaceLimits: (
    principal: Principal,
    limits: readonly UsageLimitEntry[],
    options: { readonly ifMatch: string | null; readonly requestId: string },
  ) => Promise<ReplaceUsageLimitsOutcome>
  readonly hasAnyLimits: (workspaceId?: Id<"ws">) => boolean
}

function actorIdFromScope(actor: ReturnType<typeof toWorkspaceScope>["actor"]): string {
  if (actor.kind === "user") return actor.userId
  if (actor.kind === "api_key") return actor.keyId
  return actor.component
}

function readLimitsInDb(db: SqlDbLike, workspaceId: Id<"ws">): readonly UsageLimitEntry[] {
  const rows = db
    .prepare(
      `select scope, scope_id, period, limit_micros, mode
       from usage_limit
       where workspace_id = ?
       order by scope asc, scope_id asc, period asc`,
    )
    .all(workspaceId) as {
    readonly scope: UsageLimitScope
    readonly scope_id: string
    readonly period: UsageLimitPeriod
    readonly limit_micros: number
    readonly mode: UsageLimitMode
  }[]
  return rows.map((r) => ({
    scope: r.scope,
    scopeId: r.scope_id,
    period: r.period,
    limitMicros: r.limit_micros,
    mode: r.mode,
  }))
}

export function computeUsageLimitsEtag(limits: readonly UsageLimitEntry[]): string {
  const sorted = [...limits].toSorted((a, b) =>
    `${a.scope}\0${a.scopeId}\0${a.period}`.localeCompare(`${b.scope}\0${b.scopeId}\0${b.period}`),
  )
  const digest = createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 24)
  return `"ul-${digest}"`
}

function replaceLimitsInTx(params: {
  readonly db: SqlDbLike
  readonly idGen: IdGen
  readonly scope: ReturnType<typeof toWorkspaceScope>
  readonly limits: readonly UsageLimitEntry[]
  readonly ifMatch: string
  readonly nowIso: string
}): ReplaceUsageLimitsOutcome {
  const { db, idGen, scope, limits, ifMatch, nowIso } = params
  const current = readLimitsInDb(db, scope.workspaceId)
  const currentEtag = computeUsageLimitsEtag(current)
  if (ifMatch !== "*" && ifMatch !== currentEtag) {
    return { status: "precondition_failed" }
  }

  db.prepare("delete from usage_limit where workspace_id = ?").run(scope.workspaceId)
  const ins = db.prepare(
    `insert into usage_limit (workspace_id, scope, scope_id, period, limit_micros, mode)
     values (?, ?, ?, ?, ?, ?)`,
  )
  for (const item of limits) {
    ins.run(scope.workspaceId, item.scope, item.scopeId, item.period, item.limitMicros, item.mode)
  }

  const updated = readLimitsInDb(db, scope.workspaceId)
  const nextSeq = (
    db
      .prepare("select coalesce(max(seq), 0) + 1 as s from audit_event where workspace_id = ?")
      .get(scope.workspaceId) as { s: number }
  ).s
  db.prepare(
    `insert into audit_event (workspace_id, seq, id, at, actor_type, actor_id, action, target_type, target_id, outcome, request_id, details_json)
     values (?, ?, ?, ?, ?, ?, 'usage_limits.update', 'workspace', ?, 'ok', ?, ?)`,
  ).run(
    scope.workspaceId,
    nextSeq,
    idGen.next("aud"),
    nowIso,
    scope.actor.kind,
    actorIdFromScope(scope.actor),
    scope.workspaceId,
    scope.requestId,
    JSON.stringify({ workspaceId: scope.workspaceId }),
  )
  return { status: "updated", data: updated, etag: computeUsageLimitsEtag(updated) }
}

export function createUsageService(deps: {
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
}): UsageService {
  return {
    getReport: (principal, options) => Promise.resolve(readUsageReport(deps.writer, principal, options)),
    listLimits: (principal) => {
      const scope = toWorkspaceScope(principal, "list-limits")
      const data = deps.writer.readOnly((db) => readLimitsInDb(db, scope.workspaceId))
      return Promise.resolve({ data, etag: computeUsageLimitsEtag(data) })
    },
    replaceLimits: (principal, limits, options) => {
      const ifMatch = options.ifMatch?.trim() ?? ""
      if (ifMatch.length === 0) return Promise.resolve({ status: "precondition_required" as const })
      const scope = toWorkspaceScope(principal, options.requestId)
      const nowIso = deps.clock.now().toISOString()
      return deps.writer.unitOfWork<ReplaceUsageLimitsOutcome>((db) =>
        Promise.resolve(replaceLimitsInTx({ db, idGen: deps.idGen, scope, limits, ifMatch, nowIso })),
      )
    },
    hasAnyLimits: (workspaceId) =>
      deps.writer.readOnly((db) => {
        const row = workspaceId
          ? db.prepare("select 1 from usage_limit where workspace_id = ? limit 1").get(workspaceId)
          : db.prepare("select 1 from usage_limit where workspace_id is not null limit 1").get()
        return row !== undefined
      }),
  }
}
