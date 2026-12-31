import { useEffect, useState } from "react"
import { apiClient, ApiClientError } from "../api/client"
import type { operations } from "../api/schema"

type Reply<K extends "getItem" | "getItemData" | "getItemPlotly" | "getItemSource"> =
  operations[K]["responses"][200]["content"]["application/json"]
export type Item = Reply<"getItem">
export type Figures = Reply<"getItemData">
export type Source = Reply<"getItemSource">
export type Plot = Reply<"getItemPlotly">

export function itemPath(id: string, action = "", params?: URLSearchParams) {
  const query = params?.toString()
  return "/v1/items/" + encodeURIComponent(id) + action + (query ? "?" + query : "")
}

interface Resource<T> { url: string; value?: T; status?: number }

export function useItemResource<T>(url: string) {
  const [resource, setResource] = useState<Resource<T>>()
  useEffect(() => {
    const controller = new AbortController()
    void apiClient.requestJson<T>(url, { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setResource({ url, value: data })
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResource({ url, status: error instanceof ApiClientError ? error.status : 500 })
    })
    return () => { controller.abort() }
  }, [url])
  return resource?.url === url ? resource : undefined
}

export const buttonClass = "inline-flex min-h-11 min-w-11 items-center justify-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
