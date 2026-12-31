"use client"

import { useState } from "react"

import type { ParsedProblem } from "../api/problem"
import { Disclosure } from "../primitives/Disclosure"
import { SHELL_STRINGS } from "../strings/shell"
import { resolveProblemCopy, type ProblemCopyContext } from "./copy"

export interface ProblemMessageProps {
  readonly problem: ParsedProblem
  readonly context?: ProblemCopyContext
  readonly onAction?: () => void
  readonly blocking?: boolean
  readonly className?: string
}

function ProblemAction({
  label,
  href,
  onAction,
}: {
  readonly label: string | null
  readonly href?: string
  readonly onAction?: () => void
}) {
  if (!label) return null
  const cls =
    "inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
  if (href && !onAction) {
    return (
      <a href={href} className={cls}>
        {label}
      </a>
    )
  }
  return (
    <button type="button" onClick={onAction} className={cls}>
      {label}
    </button>
  )
}

export function ProblemMessage({
  problem,
  context,
  onAction,
  blocking = false,
  className,
}: ProblemMessageProps) {
  const [copied, setCopied] = useState(false)
  const retryAfterSeconds =
    context?.retryAfterSeconds ??
    (problem.retryAfterMs === undefined ? undefined : Math.max(1, Math.ceil(problem.retryAfterMs / 1000)))
  const spec = resolveProblemCopy(problem.code, { ...context, retryAfterSeconds })

  if (spec.tone === "silent" || !spec.message) {
    return null
  }

  const toneClasses =
    spec.tone === "neutral"
      ? "border-hairline-strong bg-surface text-ink"
      : "border-bad bg-bad-soft text-bad"

  const copyRequestId = async (): Promise<void> => {
    if (!problem.requestId) return
    try {
      await navigator.clipboard.writeText(problem.requestId)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div
      role={blocking ? "alert" : "status"}
      className={`rounded-lg border px-4 py-3 text-sm ${toneClasses} ${className ?? ""}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="m-0 font-medium">{spec.message}</p>
        <ProblemAction label={spec.actionLabel} href={spec.actionHref} onAction={onAction} />
      </div>

      {problem.requestId ? (
        <Disclosure summary={SHELL_STRINGS.problem.detailsSummary} className="mt-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-ink">
            <span>
              {SHELL_STRINGS.problem.requestIdLabel}: {problem.requestId}
            </span>
            <button
              type="button"
              onClick={() => {
                void copyRequestId()
              }}
              className="inline-flex min-h-[28px] items-center rounded border border-control-border bg-surface px-2.5 text-xs font-medium text-ink hover:bg-surface-2"
            >
              {copied ? SHELL_STRINGS.problem.copiedRequestId : SHELL_STRINGS.problem.copyRequestId}
            </button>
          </div>
        </Disclosure>
      ) : null}
    </div>
  )
}
