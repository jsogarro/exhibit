import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { Id, IdGen } from "../../domain/ids"
import { executePurgeCatalogTx } from "./purge-catalog-tx"
import type { SqlWriterLike } from "./types"

export interface TombstoneLine {
  readonly id: Id<"tmb">
  readonly workspaceId: Id<"ws">
  readonly entityType: string
  readonly entityId: string
  readonly locator: string | null
  readonly sha256: string | null
  readonly deletedAt: string
  readonly deletedBy: string | null
}

export const TOMBSTONES_FILENAME = "tombstones.jsonl"

export function tombstonesFilePath(dataRoot: string): string {
  return path.join(dataRoot, TOMBSTONES_FILENAME)
}

/**
 * Single O_APPEND write of one complete NDJSON line (spec §6.5, V29).
 */
export function appendTombstoneLine(dataRoot: string, line: TombstoneLine): void {
  mkdirSync(dataRoot, { recursive: true })
  const filePath = tombstonesFilePath(dataRoot)
  const payload = Buffer.from(`${JSON.stringify(line)}\n`, "utf8")
  const fd = openSync(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
    0o644,
  )
  try {
    writeSync(fd, payload)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function parseSingleTombstoneLine(rawLine: string): TombstoneLine | null {
  try {
    const parsed = JSON.parse(rawLine) as Partial<TombstoneLine>
    if (
      typeof parsed.id !== "string" ||
      typeof parsed.workspaceId !== "string" ||
      typeof parsed.entityType !== "string" ||
      typeof parsed.entityId !== "string" ||
      typeof parsed.deletedAt !== "string"
    ) {
      return null
    }
    return {
      id: parsed.id,
      workspaceId: parsed.workspaceId,
      entityType: parsed.entityType,
      entityId: parsed.entityId,
      locator: typeof parsed.locator === "string" ? parsed.locator : null,
      sha256: typeof parsed.sha256 === "string" ? parsed.sha256 : null,
      deletedAt: parsed.deletedAt,
      deletedBy: typeof parsed.deletedBy === "string" ? parsed.deletedBy : null,
    }
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
}

function collectDedupedLines(rawLines: readonly string[]): {
  readonly lines: readonly TombstoneLine[]
  readonly hadInvalid: boolean
  readonly hadDuplicates: boolean
} {
  const seen = new Set<string>()
  const deduped: TombstoneLine[] = []
  let hadInvalid = false
  let hadDuplicates = false
  for (const entry of rawLines) {
    const rawLine = entry.trim()
    if (rawLine.length === 0) continue
    const parsed = parseSingleTombstoneLine(rawLine)
    if (!parsed) {
      hadInvalid = true
      continue
    }
    if (seen.has(parsed.id)) {
      hadDuplicates = true
      continue
    }
    seen.add(parsed.id)
    deduped.push(parsed)
  }
  return { lines: deduped, hadInvalid, hadDuplicates }
}

export function parseTombstonesFile(filePath: string): {
  readonly lines: readonly TombstoneLine[]
  readonly truncatedPartialLine: boolean
  readonly hadDuplicates: boolean
} {
  if (!existsSync(filePath)) return { lines: [], truncatedPartialLine: false, hadDuplicates: false }
  const raw = readFileSync(filePath, "utf8")
  if (raw.length === 0) return { lines: [], truncatedPartialLine: false, hadDuplicates: false }
  const split = raw.split("\n")
  let truncatedPartialLine = false
  if (!raw.endsWith("\n") && parseSingleTombstoneLine(split[split.length - 1]) === null) {
    split.pop()
    truncatedPartialLine = true
  }
  const { lines, hadInvalid, hadDuplicates } = collectDedupedLines(split)
  return { lines, truncatedPartialLine: truncatedPartialLine || hadInvalid, hadDuplicates }
}

interface RawTombstoneRow {
  readonly workspace_id: Id<"ws">
  readonly id: Id<"tmb">
  readonly entity_type: string
  readonly entity_id: string
  readonly locator: string | null
  readonly sha256: string | null
  readonly deleted_at: string
  readonly deleted_by: string | null
}

export function repairTombstonesFile(params: {
  readonly dataRoot: string
  readonly writer: SqlWriterLike
}): { readonly appended: number; readonly truncatedPartialLine: boolean; readonly total: number } {
  const filePath = tombstonesFilePath(params.dataRoot)
  const existing = parseTombstonesFile(filePath)
  const byId = new Map<string, TombstoneLine>(existing.lines.map((l) => [l.id, l]))

  const catalogRows = params.writer.readOnly(
    (db) =>
      db
        .prepare(
          "select workspace_id, id, entity_type, entity_id, locator, sha256, deleted_at, deleted_by from tombstone order by deleted_at asc, id asc",
        )
        .all() as RawTombstoneRow[],
  )

  const missing: TombstoneLine[] = []
  for (const r of catalogRows) {
    if (byId.has(r.id)) continue
    const line: TombstoneLine = {
      id: r.id,
      workspaceId: r.workspace_id,
      entityType: r.entity_type,
      entityId: r.entity_id,
      locator: r.locator,
      sha256: r.sha256,
      deletedAt: r.deleted_at,
      deletedBy: r.deleted_by,
    }
    byId.set(r.id, line)
    missing.push(line)
  }

  if (existing.truncatedPartialLine || existing.hadDuplicates) {
    mkdirSync(params.dataRoot, { recursive: true })
    const tmpPath = `${filePath}.repair-${String(process.pid)}-${String(Date.now())}`
    const content = Array.from(byId.values())
      .map((l) => JSON.stringify(l))
      .join("\n")
    writeFileSync(tmpPath, content.length > 0 ? `${content}\n` : "", "utf8")
    renameSync(tmpPath, filePath)
  } else {
    for (const line of missing) {
      appendTombstoneLine(params.dataRoot, line)
    }
  }

  return {
    appended: missing.length,
    truncatedPartialLine: existing.truncatedPartialLine,
    total: byId.size,
  }
}

export async function replayTombstonesOnCatalog(params: {
  readonly tombstonesFilePath: string
  readonly writer: SqlWriterLike
  readonly clock: Clock
  readonly idGen: IdGen
}): Promise<{ readonly purgedDocuments: number }> {
  const parsed = parseTombstonesFile(params.tombstonesFilePath)
  let purgedDocuments = 0
  for (const line of parsed.lines) {
    if (line.entityType !== "document") continue
    const docId = line.entityId as Id<"doc">
    const exists = params.writer.readOnly((db) =>
      Boolean(
        db
          .prepare("select 1 from document where workspace_id = ? and id = ?")
          .get(line.workspaceId, docId),
      ),
    )
    if (!exists) continue
    await params.writer.unitOfWork(async (db) => {
      await executePurgeCatalogTx({
        db,
        workspaceId: line.workspaceId,
        documentId: docId,
        tombstoneId: line.id,
        nowIso: params.clock.now().toISOString(),
        deletedBy: line.deletedBy,
      })
    })
    purgedDocuments += 1
  }
  return { purgedDocuments }
}
