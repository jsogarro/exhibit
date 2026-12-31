import { existsSync, mkdirSync } from "node:fs"
import * as path from "node:path"

import { RENDER_DPI } from "../../domain/extraction/stage1/prompt"
import type { SandboxRunner } from "../ports/sandbox"

export interface CropItemSandboxedInput {
  readonly sandbox: SandboxRunner
  readonly pdfPath: string
  readonly args: readonly string[] | null
  readonly outPath: string
  readonly pagePath: string
  readonly dpi?: number
  readonly timeoutMs?: number
}

export interface CropItemSandboxedResult {
  readonly path: string
  readonly isPageFallback: boolean
}

// Ported from d816987:lib/ingest/crop.ts:115-139, executing pdftoppm inside SandboxRunner (R37, R46)
export async function cropItemSandboxed(
  input: CropItemSandboxedInput,
): Promise<CropItemSandboxedResult> {
  if (!input.args || input.args.length === 0) {
    return { path: input.pagePath, isPageFallback: true }
  }
  const dpi = input.dpi ?? RENDER_DPI
  const outDir = path.dirname(input.outPath)
  mkdirSync(outDir, { recursive: true })
  const outPrefix = input.outPath.replace(/\.jpg$/i, "")
  const limits = input.timeoutMs === undefined ? undefined : { timeoutMs: input.timeoutMs }

  try {
    await input.sandbox.exec(
      "pdftoppm",
      ["-r", String(dpi), "-cropbox", ...input.args, "-jpeg", "-singlefile", input.pdfPath, outPrefix],
      { outDir, limits },
    )
    if (existsSync(input.outPath)) {
      return { path: input.outPath, isPageFallback: false }
    }
    return { path: input.pagePath, isPageFallback: true }
  } catch {
    return { path: input.pagePath, isPageFallback: true }
  }
}
