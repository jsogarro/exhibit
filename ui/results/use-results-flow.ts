"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

import { createHistoryPolicy, filterChangeAction } from "../url/history"
import type { UrlParams } from "../url/params"
import type { UrlState } from "../url/use-url-state"
import { requestKey, type PostOverrides, type SearchRequest } from "./api"
import { toRequest } from "./chips"
import { parseOperators } from "./operators"
import type { SearchController } from "./search-controller"

export type ChangeKind = "filter" | "view" | "group" | "local"

function overridesFor(params: UrlParams): PostOverrides {
  return params.mode === "keyword" ? { mode: "keyword" } : {}
}

function run(controller: SearchController, params: UrlParams): void {
  const req = toRequest(params)
  if (req.q) controller.enter(req, overridesFor(params))
  else controller.browse(req)
}

function applyTyped(params: UrlParams, text: string): UrlParams {
  const ops = parseOperators(text)
  return {
    ...params,
    q: ops.q || undefined,
    kind: ops.kind ?? params.kind,
    from: ops.from ?? params.from,
    to: ops.to ?? params.to,
    includeUndated: ops.from ? "true" : params.includeUndated,
  }
}

function locationKey(params: UrlParams): string {
  return requestKey(toRequest(params)) + (params.mode ?? "")
}

function useLocation(params: UrlParams, controller: SearchController) {
  const paramsRef = useRef(params)
  useLayoutEffect(() => { paramsRef.current = params }, [params])
  const policy = useRef(createHistoryPolicy(params.q ?? ""))
  const handled = useRef<string | null>(null)
  const [boxKey, setBoxKey] = useState(0)

  const key = locationKey(params)
  useEffect(() => {
    if (handled.current === key) return
    handled.current = key
    policy.current = createHistoryPolicy(paramsRef.current.q ?? "")
    setBoxKey((n) => n + 1)
    run(controller, paramsRef.current)
  }, [key, controller])

  return { paramsRef, policy, handled, boxKey, setBoxKey }
}

// Connects the query box, the URL and the controller: typing replaces, the first settled search pushes,
// Enter pushes a new query, and a URL change nobody here wrote (Back, a deep link) re-runs the search.
export function useResultsFlow(opts: {
  readonly params: UrlParams
  readonly write: UrlState["write"]
  readonly controller: SearchController
}) {
  const { params, write, controller } = opts
  const { paramsRef, policy, handled, boxKey, setBoxKey } = useLocation(params, controller)
  const settleTyped = useCallback(
    (req: SearchRequest) => {
      const next = { ...paramsRef.current, ...req }
      write(next, policy.current.settle(req.q ?? ""))
    },
    [write],
  )

  const onTyping = useCallback(
    (text: string) => {
      const next = applyTyped(paramsRef.current, text)
      const req = toRequest(next)
      handled.current = locationKey(next)
      if (req.q) controller.typing(req, overridesFor(next))
      else controller.browse(req)
      write(next, policy.current.typing(req.q ?? ""))
    },
    [controller, write],
  )

  const onEnterUrl = useCallback(
    (url: string) => {
      const text = new URL(url, window.location.origin).searchParams.get("q") ?? ""
      const next = applyTyped(paramsRef.current, text)
      handled.current = locationKey(next)
      run(controller, next)
      write(next, policy.current.enter(next.q ?? ""))
    },
    [controller, write],
  )

  const change = useCallback(
    (next: UrlParams, kind: ChangeKind) => {
      const previous = paramsRef.current
      const before = locationKey(previous)
      if (previous.from !== next.from || previous.to !== next.to || previous.kind !== next.kind) {
        setBoxKey((value) => value + 1)
      }
      const after = locationKey(next)
      handled.current = after
      write(next, filterChangeAction(kind))
      if (before !== after) run(controller, next)
    },
    [controller, write, setBoxKey],
  )

  return { boxKey, onEnterUrl, onTyping, change, settleTyped }
}
