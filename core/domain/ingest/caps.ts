import { z } from "zod"

export const REJECT_CODES = [
  "not_pdf",
  "too_large",
  "too_many_pages",
  "page_too_large",
  "encrypted",
  "unreadable",
  "zero_pages",
  "disk_full",
] as const

export type RejectCode = (typeof REJECT_CODES)[number]

export interface UploadCaps {
  readonly maxUploadBytes: number
  readonly maxPages: number
  readonly maxPagePoints: number
  readonly maxFilesPerBatch: number
  readonly minFreeDiskBytes: number
  readonly renderBytesPerPage: number
  readonly ingestAutoApproveMicros: number
  readonly ingestMaxMicrosPerDocument: number
}

export const DEFAULT_MAX_FILES_PER_BATCH = 100
export const DEFAULT_MIN_FREE_DISK_BYTES = 1024 * 1024 * 1024 // 1 GiB

export const WorkspaceIngestSettingsSchema = z.looseObject({
  maxUploadMb: z.number().positive().optional(),
  maxPages: z.number().int().positive().optional(),
  maxPagePoints: z.number().positive().optional(),
  maxFilesPerBatch: z.number().int().positive().optional(),
  minFreeDiskBytes: z.number().nonnegative().optional(),
  renderBytesPerPage: z.number().int().positive().optional(),
  ingestAutoApproveUsd: z.number().nonnegative().optional(),
})

export function resolveWorkspaceCaps(defaults: UploadCaps, settingsJson?: string | null): UploadCaps {
  if (!settingsJson) {
    return defaults
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(settingsJson)
  } catch {
    return defaults
  }
  const result = WorkspaceIngestSettingsSchema.safeParse(parsed)
  if (!result.success) {
    return defaults
  }
  const s = result.data
  return {
    maxUploadBytes: s.maxUploadMb === undefined ? defaults.maxUploadBytes : Math.round(s.maxUploadMb * 1024 * 1024),
    maxPages: s.maxPages ?? defaults.maxPages,
    maxPagePoints: s.maxPagePoints ?? defaults.maxPagePoints,
    maxFilesPerBatch: s.maxFilesPerBatch ?? defaults.maxFilesPerBatch,
    minFreeDiskBytes: s.minFreeDiskBytes ?? defaults.minFreeDiskBytes,
    renderBytesPerPage: s.renderBytesPerPage ?? defaults.renderBytesPerPage,
    ingestAutoApproveMicros:
      s.ingestAutoApproveUsd === undefined
        ? defaults.ingestAutoApproveMicros
        : Math.round(s.ingestAutoApproveUsd * 1_000_000),
    ingestMaxMicrosPerDocument: defaults.ingestMaxMicrosPerDocument,
  }
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const // "%PDF-"

export function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC.length) {
    return false
  }
  for (let i = 0; i < PDF_MAGIC.length; i += 1) {
    if (bytes[i] !== PDF_MAGIC[i]) {
      return false
    }
  }
  return true
}

export interface PageBox {
  readonly w: number
  readonly h: number
}

export function validatePreflightCaps(
  input: {
    readonly sizeBytes: number
    readonly pageCount: number
    readonly encrypted: boolean
    readonly pageSizes: ReadonlyMap<number, PageBox>
  },
  caps: Pick<UploadCaps, "maxUploadBytes" | "maxPages" | "maxPagePoints">,
): RejectCode | null {
  if (input.sizeBytes > caps.maxUploadBytes) {
    return "too_large"
  }
  if (input.encrypted) {
    return "encrypted"
  }
  if (input.pageCount <= 0) {
    return "zero_pages"
  }
  if (input.pageCount > caps.maxPages) {
    return "too_many_pages"
  }
  for (const dim of input.pageSizes.values()) {
    if (dim.w > caps.maxPagePoints || dim.h > caps.maxPagePoints) {
      return "page_too_large"
    }
  }
  return null
}
