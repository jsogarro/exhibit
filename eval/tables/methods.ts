import { readFileSync } from "node:fs"
import * as path from "node:path"

import { z } from "zod"

import type { PredictedTable } from "./metrics"
import type { TableMethodId } from "./rule"

export interface TableExtractionInput {
  readonly tableId: string
  readonly cropDescription: string
  readonly popplerWordGrid?: string
  readonly imageDataUrl?: string
  readonly imagePath?: string
}

export type TableExtractionResult =
  | {
      readonly status: "ok"
      readonly table: PredictedTable
      readonly costUsd: number
      readonly latencyMs: number
    }
  | {
      readonly status: "skipped"
      readonly reason: string
    }
  | {
      readonly status: "error"
      readonly reason: string
    }

export interface TableMethod {
  readonly id: TableMethodId
  isAvailable(): Promise<boolean>
  extract(input: TableExtractionInput): Promise<TableExtractionResult>
}

export interface TableModelCaller {
  call(req: {
    readonly method: Exclude<TableMethodId, "docling">
    readonly tableId: string
    readonly prompt: string
    readonly imageDataUrl?: string
  }): Promise<{
    readonly content: unknown
    readonly costUsd: number
    readonly latencyMs: number
  }>
}

export interface DoclingRunner {
  isAvailable(): Promise<boolean>
  extract(input: TableExtractionInput): Promise<{
    readonly content: unknown
    readonly latencyMs: number
  }>
}

const TableCellSchema = z
  .object({
    rowIndex: z.number().int().min(0),
    colIndex: z.number().int().min(0),
    value: z.union([z.string(), z.number(), z.null()]),
    rowHeaders: z.array(z.string()),
    colHeaders: z.array(z.string()),
    unit: z.string().nullable().optional(),
    sign: z.union([z.literal(1), z.literal(-1)]).optional(),
  })
  .strict()

const TableOutputSchema = z
  .object({
    cells: z.array(TableCellSchema),
  })
  .strict()

function loadPrompt(fileName: string): string {
  return readFileSync(path.resolve(import.meta.dirname, "prompts", fileName), "utf8")
}

export function createPopplerGridVlmMethod(caller: TableModelCaller): TableMethod {
  const promptTemplate = loadPrompt("poppler-grid-vlm.md")
  return {
    id: "poppler-grid-vlm",
    isAvailable: () => Promise.resolve(true),
    async extract(input: TableExtractionInput): Promise<TableExtractionResult> {
      const prompt = `${promptTemplate}\n\nTable: ${input.tableId}\nGrid:\n${input.popplerWordGrid ?? ""}`
      const res = await caller.call({ method: "poppler-grid-vlm", tableId: input.tableId, prompt, imageDataUrl: input.imageDataUrl })
      const parsed = TableOutputSchema.safeParse(res.content)
      if (!parsed.success) {
        return { status: "error", reason: "invalid_schema" }
      }
      return {
        status: "ok",
        table: { tableId: input.tableId, cells: parsed.data.cells },
        costUsd: res.costUsd,
        latencyMs: res.latencyMs,
      }
    },
  }
}

export function createVlmOnlyTableMethod(caller: TableModelCaller): TableMethod {
  const promptTemplate = loadPrompt("vlm-only.md")
  return {
    id: "vlm-only",
    isAvailable: () => Promise.resolve(true),
    async extract(input: TableExtractionInput): Promise<TableExtractionResult> {
      const prompt = `${promptTemplate}\n\nTable: ${input.tableId}\nCrop: ${input.cropDescription}`
      const res = await caller.call({ method: "vlm-only", tableId: input.tableId, prompt, imageDataUrl: input.imageDataUrl })
      const parsed = TableOutputSchema.safeParse(res.content)
      if (!parsed.success) {
        return { status: "error", reason: "invalid_schema" }
      }
      return {
        status: "ok",
        table: { tableId: input.tableId, cells: parsed.data.cells },
        costUsd: res.costUsd,
        latencyMs: res.latencyMs,
      }
    },
  }
}

export function createDoclingMethod(runner?: DoclingRunner): TableMethod {
  return {
    id: "docling",
    async isAvailable(): Promise<boolean> {
      if (!runner) {
        return false
      }
      return runner.isAvailable()
    },
    async extract(input: TableExtractionInput): Promise<TableExtractionResult> {
      if (!runner || !(await runner.isAvailable())) {
        return { status: "skipped", reason: "docling_unavailable" }
      }
      const res = await runner.extract(input)
      const parsed = TableOutputSchema.safeParse(res.content)
      if (!parsed.success) {
        return { status: "error", reason: "invalid_schema" }
      }
      return {
        status: "ok",
        table: { tableId: input.tableId, cells: parsed.data.cells },
        costUsd: 0,
        latencyMs: res.latencyMs,
      }
    },
  }
}
