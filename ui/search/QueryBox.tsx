"use client"

import { useCallback, useEffect, useId, useRef, useState } from "react"

import { apiClient } from "../api/client"
import { useSlots } from "../shell/slot-types"
import { SHELL_STRINGS } from "../strings/shell"
import { QueryFormField } from "./query-box-helpers"
import { SuggestList } from "./SuggestList"

export interface QueryBoxProps {
  readonly initialValue?: string
  readonly size?: "compact" | "hero"
  readonly inputRef?: React.RefObject<HTMLInputElement | null>
  readonly onNavigate?: (url: string) => void
  readonly fetchSuggestions?: (q: string, signal?: AbortSignal) => Promise<readonly string[]>
}

async function defaultFetchSuggestions(q: string, signal?: AbortSignal): Promise<readonly string[]> {
  const trimmed = q.trim()
  if (!trimmed) return []
  try {
    const res = await apiClient.requestJson<{ readonly suggestions: readonly string[] }>(
      `/v1/search/suggest?q=${encodeURIComponent(trimmed)}`,
      { signal },
    )
    return res.data.suggestions
  } catch {
    return []
  }
}

function useSuggestions(
  value: string,
  fetchSuggestions: (q: string, signal?: AbortSignal) => Promise<readonly string[]>,
): readonly string[] {
  const [suggestions, setSuggestions] = useState<readonly string[]>([])
  useEffect(() => {
    const trimmed = value.trim()
    if (!trimmed) return
    const ctrl = new AbortController()
    let active = true
    void fetchSuggestions(trimmed, ctrl.signal).then((items) => {
      if (active) setSuggestions(items)
    })
    return () => {
      active = false
      ctrl.abort()
    }
  }, [value, fetchSuggestions])
  return value.trim().length > 0 ? suggestions : []
}

export function QueryBox({
  initialValue = "",
  size = "compact",
  inputRef: externalRef,
  onNavigate,
  fetchSuggestions = defaultFetchSuggestions,
}: QueryBoxProps) {
  const slots = useSlots()
  const internalRef = useRef<HTMLInputElement | null>(null)
  const inputRef = externalRef ?? internalRef
  const inputId = useId()
  const listboxId = useId()
  const optionPrefix = useId()

  const [value, setValue] = useState(initialValue)
  const [listOpen, setListOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [submitted, setSubmitted] = useState(false)

  const visibleSuggestions = useSuggestions(value, fetchSuggestions)
  const focusInput = useCallback(() => { document.getElementById(inputId)?.focus() }, [inputId])

  const runSubmit = useCallback(
    (rawQuery: string) => {
      const trimmed = rawQuery.trim()
      if (!trimmed) return
      setListOpen(false)
      setActiveIndex(-1)
      setSubmitted(true)
      const params = new URLSearchParams()
      params.set("q", trimmed)
      const url = `/?${params.toString()}`
      if (onNavigate) onNavigate(url)
      else if (typeof window !== "undefined") window.location.assign(url)
    },
    [onNavigate],
  )

  const handleValueChange = useCallback((next: string) => {
    setValue(next)
    setSubmitted(false)
    if (next.trim().length === 0) { setListOpen(false); setActiveIndex(-1) }
  }, [])

  const activeDescendantId =
    listOpen && activeIndex >= 0 && visibleSuggestions.at(activeIndex)
      ? `${optionPrefix}-${String(activeIndex)}`
      : undefined

  return (
    <search aria-label={SHELL_STRINGS.queryBox.formLabel} className="relative flex w-full max-w-[720px] items-center">
      <QueryFormField
        inputRef={inputRef}
        inputId={inputId}
        listboxId={listboxId}
        size={size}
        value={value}
        listOpen={listOpen}
        activeDescendantId={activeDescendantId}
        accessories={slots.inputAccessories}
        focusInput={focusInput}
        onValueChange={handleValueChange}
        onBlurInput={() => { setListOpen(false); setActiveIndex(-1) }}
        onFormSubmit={(e) => { e.preventDefault(); runSubmit(value) }}
        keyCtx={{
          value, listOpen, activeIndex, suggestions: visibleSuggestions, submitted,
          runSubmit, setValue, setListOpen, setActiveIndex, setSubmitted,
          focusResults: () => { slots.resultsFocus?.() },
          blurInput: () => { inputRef.current?.blur() },
        }}
      />
      {listOpen ? (
        <SuggestList
          id={listboxId}
          suggestions={visibleSuggestions}
          activeIndex={activeIndex}
          optionIdPrefix={optionPrefix}
          onHover={setActiveIndex}
          onSelect={(picked) => { setValue(picked); runSubmit(picked) }}
        />
      ) : null}
    </search>
  )
}
