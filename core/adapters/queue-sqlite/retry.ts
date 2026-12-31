export const RETRY_LADDER_MS: readonly number[] = [
  30_000,
  120_000,
  600_000,
  3_600_000,
] as const

export const JITTER_FRACTION = 0.2

export const PRIORITY_INTERACTIVE = 100
export const PRIORITY_INGEST = 50
export const PRIORITY_MAINTENANCE = 10

const INTERACTIVE_TYPES = new Set([
  "ingest.publish_version",
  "index.keyword",
  "ask.run",
  "export.render",
  "report.render",
])

const MAINTENANCE_TYPES = new Set([
  "blobs.gc",
  "retention.sweep",
  "index.reconcile",
  "upload.gc",
  "backup.run",
  "deletion.purge",
  "purge.compact",
  "rebuild",
])

export function priorityForJobType(type: string): number {
  if (INTERACTIVE_TYPES.has(type)) {
    return PRIORITY_INTERACTIVE
  }
  if (MAINTENANCE_TYPES.has(type)) {
    return PRIORITY_MAINTENANCE
  }
  return PRIORITY_INGEST
}

export function computeRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const idx = Math.min(Math.max(0, attempt - 1), RETRY_LADDER_MS.length - 1)
  const base = RETRY_LADDER_MS[idx]
  // Jitter in [-20%, +20%]
  const factor = 1 + (random() * 2 - 1) * JITTER_FRACTION
  const clamped = Math.min(1 + JITTER_FRACTION, Math.max(1 - JITTER_FRACTION, factor))
  return Math.round(base * clamped)
}
