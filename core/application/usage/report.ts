import type { Principal } from "../local/principal"
import { toWorkspaceScope } from "../local/principal"
import type { SqlWriterLike } from "../deletion/types"
import type { GatewaySource } from "../ports/gateway"

export interface UsageBySourceRow {
  readonly source: GatewaySource
  readonly costMicros: number
  readonly calls: number
}

export interface UsageReport {
  readonly totalCostMicros: number
  readonly totalCalls: number
  readonly bySource: readonly UsageBySourceRow[]
}

export interface UsageReportOptions {
  readonly from?: string
  readonly to?: string
}

const VALID_SOURCES: readonly GatewaySource[] = ["web", "api", "mcp", "job"]

export function readUsageReport(
  writer: SqlWriterLike,
  principal: Principal,
  options: UsageReportOptions = {},
): UsageReport {
  const scope = toWorkspaceScope(principal, "usage-report")
  return writer.readOnly((db) => {
    const extraClauses: string[] = []
    const params: unknown[] = [scope.workspaceId]
    if (options.from) {
      extraClauses.push("and created_at >= ?")
      params.push(options.from)
    }
    if (options.to) {
      extraClauses.push("and created_at < ?")
      params.push(options.to)
    }
    const rows = db
      .prepare(
        `select source, coalesce(sum(cost_micros), 0) as cost_micros, count(*) as calls
         from usage_ledger
         where workspace_id = ? ${extraClauses.join(" ")}
         group by source
         order by source asc`,
      )
      .all(...params) as { readonly source: string; readonly cost_micros: number; readonly calls: number }[]

    const byMap = new Map<string, { readonly costMicros: number; readonly calls: number }>()
    let totalCostMicros = 0
    let totalCalls = 0
    for (const r of rows) {
      byMap.set(r.source, { costMicros: r.cost_micros, calls: r.calls })
      totalCostMicros += r.cost_micros
      totalCalls += r.calls
    }

    const bySource: UsageBySourceRow[] = VALID_SOURCES.map((source) => {
      const entry = byMap.get(source)
      return {
        source,
        costMicros: entry?.costMicros ?? 0,
        calls: entry?.calls ?? 0,
      }
    })

    return { totalCostMicros, totalCalls, bySource }
  })
}
