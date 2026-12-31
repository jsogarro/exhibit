import { mkdirSync, rmSync } from "node:fs"
import * as path from "node:path"

import type { Clock } from "../../domain/clock"
import type { Id } from "../../domain/ids"
import type { PdfProcessor, RenderedPageFile } from "../ports/pdf"
import type { IngestStore } from "./inbox"

export class RenderDiskFullError extends Error {
  readonly code = "disk_full"
  readonly retryable = true

  constructor() {
    super("Disk full while rendering PDF pages")
    this.name = "RenderDiskFullError"
  }
}

export interface RenderStepDeps {
  readonly dataRoot: string
  readonly pdf: PdfProcessor
  readonly ingestStore: Pick<IngestStore, "advanceWrittenBytes" | "transitionInboxState">
  readonly clock: Clock
}

export interface RenderStepInput {
  readonly workspaceId: Id<"ws">
  readonly jobId: Id<"job">
  readonly inboxItemId: Id<"up">
  readonly pdfPath: string
  readonly pageCount: number
  readonly chunkSize?: number
}

export interface RenderStepResult {
  readonly outDir: string
  readonly pages: readonly RenderedPageFile[]
  readonly totalBytesWritten: number
}

function isEnospcError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  return code === "ENOSPC" || /ENOSPC|no space left on device/i.test(err.message)
}

function collectChunkPages(
  rendered: readonly RenderedPageFile[],
  range: { readonly start: number; readonly end: number },
  out: RenderedPageFile[],
): number {
  let bytes = 0
  for (const file of rendered) {
    if (file.page < range.start || file.page > range.end) continue
    out.push(file)
    bytes += file.sizeBytes
  }
  return bytes
}

export async function runRenderStep(deps: RenderStepDeps, input: RenderStepInput): Promise<RenderStepResult> {
  const chunkSize = input.chunkSize ?? 25
  const outDir = path.join(deps.dataRoot, "tmp", input.jobId)
  const pages: RenderedPageFile[] = []
  let totalBytesWritten = 0

  try {
    mkdirSync(outDir, { recursive: true })
    for (let start = 1; start <= input.pageCount; start += chunkSize) {
      const end = Math.min(input.pageCount, start + chunkSize - 1)
      const rendered = await deps.pdf.renderPages(input.pdfPath, outDir, { firstPage: start, lastPage: end, chunkSize })
      const chunkBytes = collectChunkPages(rendered, { start, end }, pages)
      if (chunkBytes > 0) {
        totalBytesWritten += chunkBytes
        await deps.ingestStore.advanceWrittenBytes({
          workspaceId: input.workspaceId,
          inboxItemId: input.inboxItemId,
          deltaBytes: chunkBytes,
          nowIso: deps.clock.now().toISOString(),
        })
      }
    }
    return { outDir, pages, totalBytesWritten }
  } catch (err) {
    rmSync(outDir, { recursive: true, force: true })
    if (isEnospcError(err)) {
      await deps.ingestStore.transitionInboxState({
        workspaceId: input.workspaceId,
        inboxItemId: input.inboxItemId,
        nextState: "failed",
        nowIso: deps.clock.now().toISOString(),
        rejectionCode: "disk_full",
      })
      throw new RenderDiskFullError()
    }
    throw err
  }
}
