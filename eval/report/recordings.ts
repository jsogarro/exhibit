import { readdirSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { z } from "zod"
import { StaleRecordingError } from "../../core/adapters/gateway-recorded"
import type { ValidatedRuleTable } from "../../core/domain/ai/rule-table"
import { TaskSchema } from "../../core/domain/ai/tasks"

const sha = z.string().regex(/^[0-9a-f]{64}$/)
const recording = z.object({
  schemaVersion: z.literal("cs.recording/1"), task: TaskSchema, ruleId: z.string().min(1),
  rowVersion: sha, inputSha256: sha, model: z.string(),
  response: z.looseObject({
    payload: z.unknown(), actualModel: z.string(), actualProvider: z.string(),
    inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), latencyMs: z.number(),
    providerCostUsd: z.number().nullable(),
  }),
})

export function loadRecordings(directory: string) {
  const entries = readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".json")).toSorted()
  if (!entries.length) throw new Error("No recordings to replay")
  const seen = new Set<string>()
  return entries.map(name => {
    const entry = recording.parse(JSON.parse(readFileSync(join(directory, name), "utf8")))
    const cacheKey = sha.parse(basename(name, ".json"))
    if (seen.has(cacheKey)) throw new Error(`Invalid recording key in ${name}`)
    seen.add(cacheKey)
    return { ...entry, cacheKey }
  })
}

export function checkRecordingRows(recordings: ReturnType<typeof loadRecordings>, table: ValidatedRuleTable) {
  for (const entry of recordings) {
    const row = table.rules.find(rule => rule.id === entry.ruleId && rule.task === entry.task)
    if (!row) throw new Error(`Recording has no route: ${entry.ruleId}`)
    if (row.rowVersion !== entry.rowVersion) throw new StaleRecordingError(row.id, row.rowVersion, entry.rowVersion)
  }
}
