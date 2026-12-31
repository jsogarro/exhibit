import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import * as path from "node:path"

export interface Stage2Prompt {
  readonly text: string
  readonly sha256: string
}

export interface Stage2Prompts {
  readonly chartHelperCall: Stage2Prompt
  readonly tableHeaders: Stage2Prompt
  readonly checkSecond: Stage2Prompt
}

export const STAGE2_PROMPT_FILES = {
  chartHelperCall: "chart-helper-call.md",
  tableHeaders: "table-headers.md",
  checkSecond: "check-second.md",
} as const

function load(configDir: string, file: string): Stage2Prompt {
  const bytes = readFileSync(path.join(configDir, "prompts", file))
  return { text: bytes.toString("utf8"), sha256: createHash("sha256").update(bytes).digest("hex") }
}

export function loadStage2Prompts(configDir: string): Stage2Prompts {
  return {
    chartHelperCall: load(configDir, STAGE2_PROMPT_FILES.chartHelperCall),
    tableHeaders: load(configDir, STAGE2_PROMPT_FILES.tableHeaders),
    checkSecond: load(configDir, STAGE2_PROMPT_FILES.checkSecond),
  }
}
