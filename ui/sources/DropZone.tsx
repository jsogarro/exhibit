"use client"

import { useEffect, useId, useRef, useState, type RefObject } from "react"

import { SOURCES_STRINGS } from "../strings/sources"

export interface DropZoneProps {
  readonly onFilesSelected: (files: readonly File[]) => void
  readonly disabled?: boolean
}

function useDropTarget(
  zoneRef: RefObject<HTMLDivElement | null>,
  disabled: boolean,
  onFilesSelected: (files: readonly File[]) => void,
): boolean {
  const [dragActive, setDragActive] = useState(false)
  const onFilesRef = useRef(onFilesSelected)

  useEffect(() => {
    onFilesRef.current = onFilesSelected
  }, [onFilesSelected])

  useEffect(() => {
    const zone = zoneRef.current
    if (!zone) return
    const onEnter = (e: DragEvent): void => {
      e.preventDefault()
      if (!disabled) setDragActive(true)
    }
    const onLeave = (e: DragEvent): void => {
      if (!zone.contains(e.relatedTarget as Node | null)) setDragActive(false)
    }
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      setDragActive(false)
      const list = e.dataTransfer?.files
      if (!disabled && list && list.length > 0) onFilesRef.current(Array.from(list))
    }
    zone.addEventListener("dragenter", onEnter)
    zone.addEventListener("dragover", onEnter)
    zone.addEventListener("dragleave", onLeave)
    zone.addEventListener("drop", onDrop)
    return () => {
      zone.removeEventListener("dragenter", onEnter)
      zone.removeEventListener("dragover", onEnter)
      zone.removeEventListener("dragleave", onLeave)
      zone.removeEventListener("drop", onDrop)
    }
  }, [zoneRef, disabled])

  return dragActive
}

export function DropZone({ onFilesSelected, disabled = false }: DropZoneProps) {
  const zoneRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const inputId = useId()
  const dragActive = useDropTarget(zoneRef, disabled, onFilesSelected)

  return (
    <div
      ref={zoneRef}
      data-testid="sources-dropzone"
      className={`rounded-xl border-2 border-dashed p-5 transition-colors md:p-8 ${
        dragActive
          ? "border-accent bg-accent-soft"
          : "border-hairline-strong bg-surface hover:border-accent"
      }`}
    >
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        multiple
        accept="application/pdf,.pdf"
        aria-label={SOURCES_STRINGS.dropZone.inputLabel}
        disabled={disabled}
        onChange={(e) => {
          const list = e.currentTarget.files
          if (list && list.length > 0) onFilesSelected(Array.from(list))
          if (inputRef.current) inputRef.current.value = ""
        }}
        className="sr-only"
      />

      <div className="flex flex-col items-start gap-3 md:items-center md:text-center">
        <p className="m-0 hidden text-base font-semibold text-ink md:block">
          {dragActive ? SOURCES_STRINGS.dropZone.activeHeading : SOURCES_STRINGS.dropZone.heading}
        </p>
        <p className="m-0 text-sm font-medium text-ink md:hidden">
          {SOURCES_STRINGS.dropZone.narrowPrompt}
        </p>
        <p className="m-0 text-sm text-muted">{SOURCES_STRINGS.dropZone.hint}</p>
        <button
          type="button"
          disabled={disabled}
          onClick={() => { inputRef.current?.click() }}
          className="inline-flex min-h-[34px] items-center rounded bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover disabled:opacity-50"
        >
          {SOURCES_STRINGS.dropZone.chooseFiles}
        </button>
      </div>
    </div>
  )
}
