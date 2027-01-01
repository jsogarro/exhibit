import type Database from "better-sqlite3"

export const GLOBAL_TABLE_ALLOWLIST = new Set([
  "schema_migrations",
  "corpus",
  "workspace",
  "app_user",
  "lease",
])

// Deliberate soft references per spec §6.3 plus dashboard_tile.binding_id (V45)
export const SOFT_REFERENCE_COLUMNS = new Set([
  "usage_ledger.job_id",
  "usage_ledger.ask_id",
  "usage_ledger.api_key_id",
  "usage_ledger.user_id",
  "usage_reservation.api_key_id",
  "usage_quarantine.api_key_id",
  "usage_quarantine.conversation_id",
  "export.job_id",
  "observation.call_id",
  "table_cell.call_id",
  "share_link.subject_id",
  "export.subject_id",
  "comment.target_id",
  "schedule.subject_id",
  "usage_limit.scope_id",
  "idempotency_key.principal_id",
  "audit_event.target_id",
  "audit_event.actor_id",
  "tombstone.entity_id",
  "dashboard_tile.binding_id",
  "report.current_version_id",
  "dashboard.current_version_id",
])

const NON_TENANT_ID_COLUMNS = new Set([
  "workspace_id",
  "user_id",
  "owner_id",
  "author_id",
  "axis_id",
  "tile_id",
  "request_id",
  "s3_version_id",
  "legacy_db_id",
  "legacy_record_id",
  "usage_ledger.rule_id",
])

interface TableInfoRow {
  readonly name: string
  readonly pk: number
}

interface ForeignKeyRow {
  readonly id: number
  readonly seq: number
  readonly table: string
  readonly from: string
  readonly to: string
  readonly on_delete: string
}

function groupForeignKeys(fks: readonly ForeignKeyRow[]): Map<number, ForeignKeyRow[]> {
  const byId = new Map<number, ForeignKeyRow[]>()
  for (const fk of fks) {
    const group = byId.get(fk.id) ?? []
    group.push(fk)
    byId.set(fk.id, group)
  }
  return byId
}

function isCompositeWithWorkspace(group: readonly ForeignKeyRow[]): boolean {
  return group.length >= 2 && group.some((r) => r.from === "workspace_id" && r.to === "workspace_id")
}

function checkForeignKeyGroup(params: {
  readonly table: string
  readonly group: readonly ForeignKeyRow[]
  readonly tenantTables: ReadonlySet<string>
  readonly compositeFkCols: Set<string>
  readonly violations: string[]
}): void {
  const { table, group, tenantTables, compositeFkCols, violations } = params
  const targetTable = group[0].table
  const hasWorkspaceCol = group.some((r) => r.from === "workspace_id")
  const onDelete = group[0].on_delete.toUpperCase()

  if (hasWorkspaceCol && (onDelete === "SET NULL" || onDelete === "SET DEFAULT")) {
    violations.push(
      `Table "${table}" has composite FK to "${targetTable}" with forbidden ON DELETE ${onDelete}`,
    )
  }

  if (!tenantTables.has(targetTable)) {
    return
  }

  if (isCompositeWithWorkspace(group)) {
    for (const row of group) {
      if (row.from !== "workspace_id") {
        compositeFkCols.add(row.from)
      }
    }
    return
  }

  violations.push(
    `Table "${table}" references tenant table "${targetTable}" without composite (workspace_id, ...) FK`,
  )
}

function checkTenantIdColumns(params: {
  readonly table: string
  readonly cols: readonly TableInfoRow[]
  readonly compositeFkCols: ReadonlySet<string>
  readonly violations: string[]
}): void {
  const { table, cols, compositeFkCols, violations } = params
  for (const col of cols) {
    if (!col.name.endsWith("_id")) {
      continue
    }
    const qualified = `${table}.${col.name}`
    const exempt =
      NON_TENANT_ID_COLUMNS.has(col.name) ||
      NON_TENANT_ID_COLUMNS.has(qualified) ||
      SOFT_REFERENCE_COLUMNS.has(qualified)
    if (!exempt && !compositeFkCols.has(col.name)) {
      violations.push(
        `Table "${table}" column "${col.name}" lacks a composite (workspace_id, ${col.name}) FK and is not in the soft-reference list`,
      )
    }
  }
}

export function validateCatalogSchema(db: Database.Database): string[] {
  const violations: string[] = []
  const tables = db
    .prepare(
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    )
    .all() as { readonly name: string }[]

  const tenantTables = new Set(
    tables.map((t) => t.name).filter((n) => !GLOBAL_TABLE_ALLOWLIST.has(n)),
  )

  for (const { name: table } of tables) {
    const cols = db.pragma(`table_info(${table})`) as TableInfoRow[]
    const fkGroups = groupForeignKeys(db.pragma(`foreign_key_list(${table})`) as ForeignKeyRow[])
    const isTenant = !GLOBAL_TABLE_ALLOWLIST.has(table)

    if (isTenant && cols.find((c) => c.pk === 1)?.name !== "workspace_id") {
      violations.push(`Table "${table}" must lead its primary key with workspace_id`)
    }

    const compositeFkCols = new Set<string>()
    for (const group of fkGroups.values()) {
      checkForeignKeyGroup({ table, group, tenantTables, compositeFkCols, violations })
    }

    if (isTenant) {
      checkTenantIdColumns({ table, cols, compositeFkCols, violations })
    }
  }

  return violations
}
