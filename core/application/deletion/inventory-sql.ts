export interface ParsedFk {
  readonly columns: readonly string[]
  readonly targetTable: string
  readonly targetColumns: readonly string[]
}

export interface ParsedTable {
  readonly name: string
  readonly columns: readonly string[]
  readonly foreignKeys: readonly ParsedFk[]
}

export function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "")
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let cur = ""
  for (const ch of body) {
    if (ch === "(") depth += 1
    else if (ch === ")") depth -= 1
    if (ch === "," && depth === 0) {
      parts.push(cur.trim())
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur.trim().length > 0) parts.push(cur.trim())
  return parts
}

function parseTableEntries(entries: readonly string[]): {
  readonly columns: readonly string[]
  readonly foreignKeys: readonly ParsedFk[]
} {
  const columns: string[] = []
  const foreignKeys: ParsedFk[] = []
  for (const entry of entries) {
    const fkMatch =
      /^foreign\s+key\s*\(([^)]+)\)\s*references\s+([a-z_][a-z0-9_]*)\s*\(([^)]+)\)/i.exec(entry)
    if (fkMatch) {
      foreignKeys.push({
        columns: fkMatch[1].split(",").map((c) => c.trim().toLowerCase()),
        targetTable: fkMatch[2].toLowerCase(),
        targetColumns: fkMatch[3].split(",").map((c) => c.trim().toLowerCase()),
      })
      continue
    }
    if (/^(?:primary\s+key|unique|check|constraint)\b/i.test(entry)) continue
    const colMatch = /^([a-z_][a-z0-9_]*)\s+/i.exec(entry)
    if (!colMatch) continue
    const colName = colMatch[1].toLowerCase()
    columns.push(colName)
    const inlineRef = /references\s+([a-z_][a-z0-9_]*)\s*\(([^)]+)\)/i.exec(entry)
    if (inlineRef) {
      foreignKeys.push({
        columns: [colName],
        targetTable: inlineRef[1].toLowerCase(),
        targetColumns: inlineRef[2].split(",").map((c) => c.trim().toLowerCase()),
      })
    }
  }
  return { columns, foreignKeys }
}

function findMatchingParen(source: string, start: number): number {
  let depth = 1
  let idx = start
  while (idx < source.length && depth > 0) {
    if (source[idx] === "(") depth += 1
    else if (source[idx] === ")") depth -= 1
    idx += 1
  }
  return idx
}

export function parseSqlTablesAndFks(sql: string): readonly ParsedTable[] {
  const cleaned = stripSqlComments(sql)
  const tables: ParsedTable[] = []
  const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z_][a-z0-9_]*)\s*\(/gi
  let match = re.exec(cleaned)
  while (match !== null) {
    const name = match[1].toLowerCase()
    const bodyStart = re.lastIndex
    const endIdx = findMatchingParen(cleaned, bodyStart)
    const entries = splitTopLevelCommas(cleaned.slice(bodyStart, endIdx - 1))
    const { columns, foreignKeys } = parseTableEntries(entries)
    tables.push({ name, columns, foreignKeys })
    re.lastIndex = endIdx
    match = re.exec(cleaned)
  }
  return tables
}

function isDeleteEdge(tableName: string, targetTable: string, targetSet: ReadonlySet<string>): boolean {
  if (targetTable === tableName || !targetSet.has(targetTable)) return false
  return !(tableName === "document" && targetTable === "document_version")
}

function buildFkGraph(
  parsed: readonly ParsedTable[],
  targetTables: readonly string[],
): { readonly parentsOf: Map<string, Set<string>>; readonly childrenOf: Map<string, Set<string>> } {
  const targetSet = new Set(targetTables)
  const parentsOf = new Map(targetTables.map((t) => [t, new Set<string>()]))
  const childrenOf = new Map(targetTables.map((t) => [t, new Set<string>()]))
  for (const t of parsed) {
    if (!targetSet.has(t.name)) continue
    for (const fk of t.foreignKeys) {
      if (!isDeleteEdge(t.name, fk.targetTable, targetSet)) continue
      parentsOf.get(t.name)?.add(fk.targetTable)
      childrenOf.get(fk.targetTable)?.add(t.name)
    }
  }
  return { parentsOf, childrenOf }
}

function decrementParents(
  parents: Iterable<string>,
  remainingChildren: Map<string, number>,
  queue: string[],
): void {
  for (const parent of parents) {
    const next = (remainingChildren.get(parent) ?? 1) - 1
    remainingChildren.set(parent, next)
    if (next === 0) queue.push(parent)
  }
}

/**
 * Topologically orders target tables so child tables referencing parent tables are deleted first.
 */
export function deriveFkDeleteOrder(sql: string, targetTables: readonly string[]): readonly string[] {
  const { parentsOf, childrenOf } = buildFkGraph(parseSqlTablesAndFks(sql), targetTables)
  const remainingChildren = new Map<string, number>(
    targetTables.map((t) => [t, childrenOf.get(t)?.size ?? 0]),
  )
  const queue = targetTables.filter((t) => (remainingChildren.get(t) ?? 0) === 0)
  const ordered: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()
    if (cur === undefined) break
    ordered.push(cur)
    decrementParents(parentsOf.get(cur) ?? [], remainingChildren, queue)
  }
  for (const t of targetTables) {
    if (!ordered.includes(t)) ordered.push(t)
  }
  return ordered
}
