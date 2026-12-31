"use client"

import { useEffect, useRef, useSyncExternalStore } from "react"

import { SHELL_STRINGS } from "../strings/shell"

export interface X1Props {
  readonly status?: 401 | 403
}

function subscribeLocation(onChange: () => void): () => void {
  if (typeof window !== "undefined") window.addEventListener("popstate", onChange)
  return () => {
    if (typeof window !== "undefined") window.removeEventListener("popstate", onChange)
  }
}

function readLocationHref(): string {
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
  return current || "/"
}

export function X1({ status = 401 }: X1Props) {
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const continueHref = useSyncExternalStore(subscribeLocation, readLocationHref, () => "/")

  useEffect(() => {
    document.title = `Sign in · ${SHELL_STRINGS.productName}`
    headingRef.current?.focus()
  }, [])

  const httpStatusLabel = status === 403 ? "403 Forbidden" : "401 Unauthorized"

  return (
    <main
      id="main"
      data-testid="x1-page"
      data-http-status={httpStatusLabel}
      className="mx-auto flex min-h-screen max-w-xl flex-col justify-center px-6 py-12"
    >
      <div className="rounded-lg border border-hairline bg-surface p-8 shadow-sh-2">
        <p className="mb-3 text-sm font-semibold text-accent">{SHELL_STRINGS.productName}</p>
        <h1
          ref={headingRef}
          tabIndex={-1}
          className="m-0 text-xl font-semibold leading-tight text-ink focus:outline-none"
        >
          {SHELL_STRINGS.x1.heading}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-2">{SHELL_STRINGS.x1.body}</p>
        <div className="mt-6">
          <a
            href={continueHref}
            className="inline-flex min-h-[34px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover"
          >
            {SHELL_STRINGS.x1.continueLink}
          </a>
        </div>
      </div>
    </main>
  )
}
