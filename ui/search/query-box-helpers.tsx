"use client"

import type { KeyboardEvent, SyntheticEvent } from "react"

import type { InputAccessorySlot } from "../shell/slot-types"
import { SHELL_STRINGS } from "../strings/shell"

export interface KeyHandlerContext {
  readonly value: string
  readonly listOpen: boolean
  readonly activeIndex: number
  readonly suggestions: readonly string[]
  readonly submitted: boolean
  readonly runSubmit: (q: string) => void
  readonly setValue: (next: string) => void
  readonly setListOpen: (open: boolean) => void
  readonly setActiveIndex: (idx: number) => void
  readonly setSubmitted: (v: boolean) => void
  readonly focusResults: () => void
  readonly blurInput: () => void
}

function handleArrowDown(ctx: KeyHandlerContext): void {
  if (ctx.listOpen && ctx.suggestions.length > 0) {
    if (ctx.activeIndex < ctx.suggestions.length - 1) {
      ctx.setActiveIndex(ctx.activeIndex + 1)
    } else {
      ctx.setListOpen(false)
      ctx.setActiveIndex(-1)
      ctx.focusResults()
    }
    return
  }
  if (ctx.submitted) {
    ctx.focusResults()
  } else if (ctx.suggestions.length > 0) {
    ctx.setListOpen(true)
    ctx.setActiveIndex(0)
  }
}

function handleEscapeKey(ctx: KeyHandlerContext): void {
  if (ctx.listOpen) {
    ctx.setListOpen(false)
    ctx.setActiveIndex(-1)
  } else if (ctx.value.length > 0) {
    ctx.setValue("")
    ctx.setSubmitted(false)
  } else {
    ctx.blurInput()
  }
}

function handleEnterKey(e: KeyboardEvent<HTMLInputElement>, ctx: KeyHandlerContext): void {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  e.preventDefault()
  const picked = ctx.listOpen && ctx.activeIndex >= 0 ? ctx.suggestions.at(ctx.activeIndex) : undefined
  if (picked) ctx.setValue(picked)
  ctx.runSubmit(picked ?? ctx.value)
}

export function dispatchQueryKey(e: KeyboardEvent<HTMLInputElement>, ctx: KeyHandlerContext): void {
  if (e.key === "Tab") return
  if (e.key === "Enter") {
    handleEnterKey(e, ctx)
    return
  }
  if (e.key === "ArrowDown") {
    e.preventDefault()
    handleArrowDown(ctx)
    return
  }
  if (e.key === "ArrowUp" && ctx.listOpen && ctx.suggestions.length > 0) {
    e.preventDefault()
    ctx.setActiveIndex(ctx.activeIndex > 0 ? ctx.activeIndex - 1 : ctx.suggestions.length - 1)
    return
  }
  if (e.key === "Escape") {
    e.preventDefault()
    handleEscapeKey(ctx)
  }
}

export interface QueryFormFieldProps {
  readonly inputRef: React.RefObject<HTMLInputElement | null>
  readonly inputId: string
  readonly listboxId: string
  readonly size: "compact" | "hero"
  readonly value: string
  readonly listOpen: boolean
  readonly activeDescendantId: string | undefined
  readonly accessories: readonly InputAccessorySlot[]
  readonly keyCtx: KeyHandlerContext
  readonly onValueChange: (next: string) => void
  readonly onBlurInput: () => void
  readonly onFormSubmit: (e: SyntheticEvent<HTMLFormElement>) => void
  readonly focusInput: () => void
}

export function QueryFormField({
  inputRef,
  inputId,
  listboxId,
  size,
  value,
  listOpen,
  activeDescendantId,
  accessories,
  keyCtx,
  onValueChange,
  onBlurInput,
  onFormSubmit,
  focusInput,
}: QueryFormFieldProps) {
  return (
    <form onSubmit={onFormSubmit} className="w-full">
      <div
        className={`flex w-full items-center gap-2 rounded-xl border border-control-border bg-surface px-3 shadow-sh-1 focus-within:border-accent ${
          size === "hero" ? "min-h-[54px] text-base" : "min-h-[40px] text-sm"
        }`}
      >
        <label htmlFor={inputId} className="sr-only">
          {SHELL_STRINGS.queryBox.formLabel}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeDescendantId}
          value={value}
          placeholder={SHELL_STRINGS.queryBox.placeholder}
          onChange={(e) => { onValueChange(e.target.value) }}
          onKeyDown={(e) => { dispatchQueryKey(e, keyCtx) }}
          onBlur={onBlurInput}
          className="min-h-[32px] min-w-0 flex-1 border-0 bg-transparent text-ink placeholder:text-muted focus:outline-none"
        />
        {accessories.map((acc) => (
          <div key={acc.id} className="inline-flex shrink-0 items-center">
            {acc.render({ value, setValue: onValueChange, focusInput })}
          </div>
        ))}
      </div>
    </form>
  )
}
