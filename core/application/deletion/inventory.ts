import type { BlobRefColumn } from "../blobs/gc"
import { type ParsedTable, parseSqlTablesAndFks, stripSqlComments } from "./inventory-sql"

export {
  deriveFkDeleteOrder,
  type ParsedFk,
  type ParsedTable,
  parseSqlTablesAndFks,
} from "./inventory-sql"

export type PurgeRule = "delete" | "redact" | "null" | "keep-ids" | "keep-user" | "none"

export const TABLE_INVENTORY: Readonly<Record<string, PurgeRule>> = {
  schema_migrations: "none",
  corpus: "none",
  workspace: "none",
  app_user: "none",
  lease: "none",
  index_generation: "none",
  membership: "none",
  source: "none",
  upload_batch: "none",
  corpus_stats: "none",
  audit_prune_mark: "none",
  schedule: "none",
  usage_limit: "none",
  usage_quarantine: "none",
  usage_reservation: "none",
  blob: "delete",
  tombstone: "none",
  tombstone_blob: "delete",
  audit_event: "keep-ids",
  usage_ledger: "keep-ids",
  publisher: "delete",
  publication_series: "delete",
  edition: "delete",
  document: "delete",
  document_version: "delete",
  inbox_item: "delete",
  extraction_artifact: "delete",
  page: "delete",
  item: "delete",
  item_version: "delete",
  item_match: "delete",
  chart: "delete",
  chart_axis: "delete",
  series: "delete",
  observation: "delete",
  data_table: "delete",
  table_cell: "delete",
  correction: "delete",
  chart_family: "delete",
  chart_family_member: "delete",
  series_lineage: "delete",
  series_lineage_member: "delete",
  series_change: "delete",
  index_state: "delete",
  legacy_map: "delete",
  asset: "delete",
  user_view: "delete",
  user_state: "delete",
  collection: "keep-user",
  collection_member: "delete",
  report: "keep-user",
  report_version: "null",
  report_source: "delete",
  dashboard: "keep-user",
  dashboard_version: "keep-user",
  dashboard_tile: "null",
  dashboard_proposal: "delete",
  saved_search: "keep-user",
  alert_rule: "keep-user",
  alert_event: "delete",
  notification: "redact",
  comment: "keep-user",
  mention: "keep-user",
  ask: "redact",
  conversation: "keep-user",
  conversation_source: "delete",
  conversation_turn: "redact",
  conversation_dispatch: "keep-ids",
  export: "null",
  job: "redact",
  job_event: "redact",
  idempotency_key: "redact",
} as const

export const BLOB_KIND_INVENTORY: Readonly<Record<string, PurgeRule>> = {
  pdf: "delete",
  page: "delete",
  text_layer: "delete",
  crop: "delete",
  crop_variant: "delete",
  canonical_page: "delete",
  manifest: "delete",
  raw_response: "delete",
  export: "delete",
  report: "delete",
} as const

export const REQUIRED_BLOB_KINDS = [
  "pdf",
  "page",
  "text_layer",
  "crop",
  "crop_variant",
  "canonical_page",
  "manifest",
  "raw_response",
  "export",
  "report",
] as const

export interface ValidatePurgeInventoryInput {
  readonly sql: string
  readonly tableInventory: Readonly<Record<string, PurgeRule>>
  readonly blobKindInventory: Readonly<Record<string, PurgeRule>>
  readonly blobRefColumns: readonly BlobRefColumn[]
  readonly exemptHashColumns: readonly BlobRefColumn[]
}

export interface ValidatePurgeInventoryResult {
  readonly ok: boolean
  readonly errors: readonly string[]
}

function hasBlobCompositeFk(table: ParsedTable, col: string): boolean {
  return table.foreignKeys.some(
    (fk) =>
      fk.targetTable === "blob" &&
      fk.columns.length === 2 &&
      fk.columns[0] === "workspace_id" &&
      fk.columns[1] === col &&
      fk.targetColumns.length === 2 &&
      fk.targetColumns[0] === "workspace_id" &&
      fk.targetColumns[1] === "sha256",
  )
}

function extractAssetKindsFromSql(sql: string): string[] {
  const m = /create\s+table\s+asset\b[\s\S]*?kind\s+text\s+not\s+null\s+check\s*\(\s*kind\s+in\s*\(([^)]+)\)/i.exec(
    stripSqlComments(sql),
  )
  if (!m) return []
  return Array.from(m[1].matchAll(/'([^']+)'/g), (hit) => hit[1])
}

function checkTableBlobFks(table: ParsedTable, refSet: ReadonlySet<string>, errors: string[]): void {
  for (const fk of table.foreignKeys) {
    const isBlobFk = fk.targetTable === "blob" && fk.columns.length === 2 && fk.columns[0] === "workspace_id"
    if (!isBlobFk) continue
    const key = `${table.name}.${fk.columns[1]}`
    if (!refSet.has(key)) {
      errors.push(`Live blob-reference column "${key}" has FK to blob but is missing from listBlobRefs`)
    }
  }
}

function checkTableHashColumns(params: {
  readonly table: ParsedTable
  readonly refSet: ReadonlySet<string>
  readonly exemptSet: ReadonlySet<string>
  readonly errors: string[]
}): void {
  const { table, refSet, exemptSet, errors } = params
  for (const col of table.columns) {
    if (col !== "sha256" && !col.endsWith("_sha256")) continue
    const key = `${table.name}.${col}`
      if (!refSet.has(key) && !exemptSet.has(key)) {
        errors.push(`Hash column "${key}" is in neither listBlobRefs nor EXEMPT_BLOB_HASH_COLUMNS`)
      }
  }
}

function checkBlobRefList(
  refs: readonly BlobRefColumn[],
  tableMap: ReadonlyMap<string, ParsedTable>,
  errors: string[],
): void {
  for (const ref of refs) {
    const t = tableMap.get(ref.table)
    if (!t?.columns.includes(ref.column)) {
      errors.push(`listBlobRefs entry "${ref.table}.${ref.column}" does not exist in schema`)
      continue
    }
    if (!hasBlobCompositeFk(t, ref.column)) {
      errors.push(`listBlobRefs column "${ref.table}.${ref.column}" lacks composite FK to blob(workspace_id, sha256)`)
    }
  }
}

export function validatePurgeInventorySchema(
  input: ValidatePurgeInventoryInput,
): ValidatePurgeInventoryResult {
  const errors: string[] = []
  const tables = parseSqlTablesAndFks(input.sql)
  const tableMap = new Map(tables.map((t) => [t.name, t]))

  for (const t of tables) {
    if (!(t.name in input.tableInventory)) errors.push(`Catalog table "${t.name}" is missing from TABLE_INVENTORY`)
  }
  for (const kind of new Set<string>([...REQUIRED_BLOB_KINDS, ...extractAssetKindsFromSql(input.sql)])) {
    if (!(kind in input.blobKindInventory)) errors.push(`Blob kind "${kind}" is missing from BLOB_KIND_INVENTORY`)
  }

  const refSet = new Set(input.blobRefColumns.map((r) => `${r.table}.${r.column}`))
  const exemptSet = new Set(input.exemptHashColumns.map((r) => `${r.table}.${r.column}`))
  checkBlobRefList(input.blobRefColumns, tableMap, errors)
  for (const table of tables) {
    if (table.name === "blob") continue
    checkTableBlobFks(table, refSet, errors)
    checkTableHashColumns({ table, refSet, exemptSet, errors })
  }
  return { ok: errors.length === 0, errors }
}
