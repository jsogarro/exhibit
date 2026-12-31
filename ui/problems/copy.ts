import type { GeneratedProblemCode, UiProblemCode } from "../api/problem"

export type ApiProblemCode = GeneratedProblemCode

export interface ProblemCopySpec {
  readonly message: string
  readonly actionLabel: string | null
  readonly actionHref?: string
  readonly tone: "error" | "neutral" | "silent"
  readonly autoRetry?: boolean
}

export interface ProblemCopyContext {
  readonly fileName?: string
  readonly thing?: string
  readonly retryAfterSeconds?: number
  readonly settingName?: string
}

const GENERIC_INTERNAL: ProblemCopySpec = {
  message: "Something went wrong.",
  actionLabel: "Try again",
  tone: "error",
}

export const PROBLEM_COPY = {
  offline: {
    message: "Exhibit isn't responding. Is `chart-search start` still running?",
    actionLabel: "Try again",
    tone: "error",
  },
  not_found: {
    message: "This item is no longer in the library.",
    actionLabel: "Back",
    tone: "error",
  },
  precondition_failed: {
    message: "This changed in another window. Reload to see the latest version.",
    actionLabel: "Reload",
    tone: "error",
  },
  conflict: {
    message: "This action can no longer be completed because the item or job has already changed.",
    actionLabel: "Refresh",
    tone: "error",
  },
  idempotency_in_progress: {
    message: "",
    actionLabel: null,
    tone: "silent",
    autoRetry: true,
  },
  not_pdf: {
    message: "This file isn't a PDF.",
    actionLabel: "Remove",
    tone: "error",
  },
  unsupported_media_type: {
    message: "This file or audio format isn't supported.",
    actionLabel: "Remove",
    tone: "error",
  },
  payload_too_large: {
    message: "This file is larger than this library's upload limit.",
    actionLabel: "Remove",
    tone: "error",
  },
  too_many_pages: {
    message: "This file has more pages than this library accepts.",
    actionLabel: "Remove",
    tone: "error",
  },
  pdf_encrypted: {
    message: "This file is password-protected. Save an unlocked copy and add that.",
    actionLabel: "Remove",
    tone: "error",
  },
  checksum_mismatch: {
    message: "This file changed while uploading.",
    actionLabel: "Retry",
    tone: "error",
  },
  url_expired: {
    message: "That link or upload session expired.",
    actionLabel: "Retry",
    tone: "error",
  },
  storage_full: {
    message: "Not enough disk space to add this. Free some space, then retry.",
    actionLabel: "Retry",
    tone: "error",
  },
  disk_full: {
    message: "Not enough disk space to add this. Free some space, then retry.",
    actionLabel: "Retry",
    tone: "error",
  },
  budget_exhausted: {
    message: "A spending limit stopped this. Limits are in Settings → Usage.",
    actionLabel: "Open settings",
    actionHref: "/settings/usage",
    tone: "error",
  },
  rate_limited: {
    message: "",
    actionLabel: null,
    tone: "silent",
  },
  maintenance_in_progress: {
    message: "Tidying up storage. Trying again in a moment.",
    actionLabel: null,
    tone: "neutral",
    autoRetry: true,
  },
  catalog_busy: {
    message: "Tidying up storage. Trying again in a moment.",
    actionLabel: null,
    tone: "neutral",
    autoRetry: true,
  },
  capability_unavailable: {
    message: "This service isn't available right now.",
    actionLabel: "Try again",
    tone: "error",
  },
  policy: {
    message: "No model allowed by your privacy setting can do this.",
    actionLabel: "Open settings",
    actionHref: "/settings/models",
    tone: "error",
  },
  render_sandbox_unavailable: {
    message: "PDF export can't start on this computer.",
    actionLabel: null,
    tone: "error",
  },
  inaccessible: {
    message: "A source is in the trash. Restore it to continue.",
    actionLabel: "Open trash",
    actionHref: "/library/trash",
    tone: "error",
  },
  invalid_cursor: {
    message: "",
    actionLabel: null,
    tone: "silent",
  },
  unauthenticated: {
    message: "Open Exhibit from the link printed by chart-search start.",
    actionLabel: null,
    tone: "error",
  },
  forbidden: {
    message: "Open Exhibit from the link printed by chart-search start.",
    actionLabel: null,
    tone: "error",
  },
  zero_pages: {
    message: "This file has no pages.",
    actionLabel: "Remove",
    tone: "error",
  },
  unreadable: {
    message: "This file couldn't be read.",
    actionLabel: "Remove",
    tone: "error",
  },
  page_too_large: {
    message: "This file has a page too large to read.",
    actionLabel: "Remove",
    tone: "error",
  },
  approval_ceiling_exceeded: {
    message: "This is above your approval limit.",
    actionLabel: "Open Settings → Usage",
    actionHref: "/settings/usage",
    tone: "error",
  },
  duplicate: {
    message: "Already in your library.",
    actionLabel: "Open the existing document",
    tone: "neutral",
  },
  precondition_required: GENERIC_INTERNAL,
  invalid_parameter: GENERIC_INTERNAL,
  workspace_required: GENERIC_INTERNAL,
  owner_inactive: GENERIC_INTERNAL,
  idempotency_key_required: GENERIC_INTERNAL,
  idempotency_key_reuse: GENERIC_INTERNAL,
  mode_requires_post: GENERIC_INTERNAL,
  internal: GENERIC_INTERNAL,
} as const satisfies Record<UiProblemCode, ProblemCopySpec>

const FILE_MESSAGE_BUILDERS: Readonly<Record<string, (file: string) => string>> = {
  not_pdf: (f) => `${f} isn't a PDF.`,
  payload_too_large: (f) => `${f} is larger than this library's upload limit.`,
  too_many_pages: (f) => `${f} has more pages than this library accepts.`,
  pdf_encrypted: (f) => `${f} is password-protected. Save an unlocked copy and add that.`,
  checksum_mismatch: (f) => `${f} changed while uploading.`,
  zero_pages: (f) => `${f} has no pages.`,
  unreadable: (f) => `${f} couldn't be read.`,
  page_too_large: (f) => `${f} has a page too large to read.`,
}

function isKnownCode(code: string): code is UiProblemCode {
  return Object.hasOwn(PROBLEM_COPY, code)
}

export function resolveProblemCopy(code: string, ctx: ProblemCopyContext = {}): ProblemCopySpec {
  const base: ProblemCopySpec = isKnownCode(code) ? PROBLEM_COPY[code] : PROBLEM_COPY.internal
  const file = ctx.fileName?.trim()
  const fileBuilder = file ? FILE_MESSAGE_BUILDERS[code] : undefined
  if (file && fileBuilder) {
    return { ...base, message: fileBuilder(file) }
  }
  if (code === "not_found" && ctx.thing) {
    return { ...base, message: `This ${ctx.thing} is no longer in the library.` }
  }
  if ((code === "maintenance_in_progress" || code === "catalog_busy") && ctx.retryAfterSeconds !== undefined) {
    return { ...base, message: `Tidying up storage. Trying again in ${String(ctx.retryAfterSeconds)} s.` }
  }
  if (code === "render_sandbox_unavailable" && ctx.settingName) {
    return { ...base, message: `PDF export can't start on this computer. Setting to check: ${ctx.settingName}.` }
  }
  return base
}
