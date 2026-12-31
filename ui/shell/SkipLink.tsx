"use client"

import { SHELL_STRINGS } from "../strings/shell"

export interface SkipLinkProps {
  readonly hasResultsGrid?: boolean
}

export function SkipLink({ hasResultsGrid = false }: SkipLinkProps) {
  const href = hasResultsGrid ? "#results-grid" : "#main"
  const label = hasResultsGrid ? SHELL_STRINGS.skipToResults : SHELL_STRINGS.skipToContent

  return (
    <a
      href={href}
      data-testid="skip-link"
      className="skip-link fixed left-3 top-3 z-[60] inline-flex min-h-[34px] items-center rounded bg-accent px-4 py-1.5 text-sm font-medium text-on-accent shadow-sh-2"
    >
      {label}
    </a>
  )
}
