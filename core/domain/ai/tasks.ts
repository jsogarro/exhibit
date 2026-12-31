import { z } from "zod"

export const TASKS = [
  "extract.page.detect",
  "extract.table.cells",
  "extract.chart.series",
  "extract.check.second",
  "embed.text",
  "embed.image",
  "rerank",
  "answer.plan",
  "answer.write",
  "answer.judge",
  "dashboard.plan",
  "dashboard.bind",
  "report.compose",
  "stt",
  "tts",
] as const

export type Task = (typeof TASKS)[number]
export const TaskSchema = z.enum(TASKS)

export const CAPABILITIES = [
  "vision",
  "json_schema",
  "long_context",
  "rerank",
  "stt",
  "tts",
  "embeddings",
] as const

export type Capability = (typeof CAPABILITIES)[number]
export const CapabilitySchema = z.enum(CAPABILITIES)

export const CHART_KINDS = [
  "line",
  "bar",
  "stacked",
  "scatter",
  "pie",
  "map",
  "other",
  "unknown",
] as const

export type ChartKind = (typeof CHART_KINDS)[number]
export const ChartKindSchema = z.enum(CHART_KINDS)

export const OPTIONAL_CAPABILITY_TASKS: ReadonlySet<Task> = new Set<Task>([
  "stt",
  "tts",
  "rerank",
  "embed.image",
])

export const GATED_TASKS: ReadonlySet<Task> = new Set<Task>([
  "extract.chart.series",
  "extract.table.cells",
  "answer.plan",
  "answer.write",
  "answer.judge",
])

export function isGatedTask(task: Task): boolean {
  return GATED_TASKS.has(task)
}

export function isOptionalCapabilityTask(task: Task): boolean {
  return OPTIONAL_CAPABILITY_TASKS.has(task)
}
