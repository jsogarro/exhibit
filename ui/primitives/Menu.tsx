"use client"

import { useEffect, useId, useRef, useState } from "react"

export interface MenuItem {
  readonly id: string
  readonly label: string
  readonly href?: string
  readonly onSelect?: () => void
}

export interface MenuProps {
  readonly label: string
  readonly triggerLabel: string
  readonly items: readonly MenuItem[]
  readonly align?: "left" | "right"
  readonly className?: string
}

function MenuOption({
  item,
  index,
  isActive,
  onBindRef,
  onClose,
  onCloseLink,
}: {
  readonly item: MenuItem
  readonly index: number
  readonly isActive: boolean
  readonly onBindRef: (idx: number, el: HTMLElement | null) => void
  readonly onClose: () => void
  readonly onCloseLink: () => void
}) {
  if (item.href) {
    return (
      <a
        ref={(el) => {
          onBindRef(index, el)
        }}
        role="menuitem"
        href={item.href}
        tabIndex={isActive ? 0 : -1}
        onClick={onCloseLink}
        className="flex min-h-[32px] w-full items-center rounded-sm px-3 py-1.5 text-sm text-ink hover:bg-accent-soft hover:text-accent-ink"
      >
        {item.label}
      </a>
    )
  }
  return (
    <button
      ref={(el) => {
        onBindRef(index, el)
      }}
      type="button"
      role="menuitem"
      tabIndex={isActive ? 0 : -1}
      onClick={() => {
        item.onSelect?.()
        onClose()
      }}
      className="flex min-h-[32px] w-full items-center rounded-sm px-3 py-1.5 text-left text-sm text-ink hover:bg-accent-soft hover:text-accent-ink"
    >
      {item.label}
    </button>
  )
}

function MenuDropdown({
  menuId,
  triggerLabel,
  items,
  align,
  activeIndex,
  onBindRef,
  onMove,
  onClose,
  onCloseLink,
}: {
  readonly menuId: string
  readonly triggerLabel: string
  readonly items: readonly MenuItem[]
  readonly align: "left" | "right"
  readonly activeIndex: number
  readonly onBindRef: (idx: number, el: HTMLElement | null) => void
  readonly onMove: (nextIdx: number) => void
  readonly onClose: () => void
  readonly onCloseLink: () => void
}) {
  return (
    <div
      id={menuId}
      role="menu"
      aria-label={triggerLabel}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault()
          onClose()
        } else if (e.key === "ArrowDown") {
          e.preventDefault()
          onMove((activeIndex + 1) % items.length)
        } else if (e.key === "ArrowUp") {
          e.preventDefault()
          onMove((activeIndex - 1 + items.length) % items.length)
        } else if (e.key === "Home") {
          e.preventDefault()
          onMove(0)
        } else if (e.key === "End") {
          e.preventDefault()
          onMove(items.length - 1)
        }
      }}
      className={`absolute top-full z-40 mt-1.5 min-w-[180px] rounded-lg border border-hairline bg-surface p-1 shadow-sh-2 ${
        align === "right" ? "right-0" : "left-0"
      }`}
    >
      {items.map((item, idx) => (
        <MenuOption
          key={item.id}
          item={item}
          index={idx}
          isActive={idx === activeIndex}
          onBindRef={onBindRef}
          onClose={onClose}
          onCloseLink={onCloseLink}
        />
      ))}
    </div>
  )
}

export function Menu({ label, triggerLabel, items, align = "right", className }: MenuProps) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const menuId = useId()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const itemRefs = useRef<(HTMLElement | null)[]>([])
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener("mousedown", onPointerDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
    }
  }, [open])

  const openMenuAt = (idx: number): void => {
    setActiveIndex(idx)
    setOpen(true)
    queueMicrotask(() => {
      itemRefs.current[idx]?.focus()
    })
  }

  const moveFocus = (idx: number): void => {
    setActiveIndex(idx)
    itemRefs.current[idx]?.focus()
  }

  const closeAndRestore = (): void => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  const bindItemRef = (idx: number, el: HTMLElement | null): void => {
    itemRefs.current[idx] = el
  }

  return (
    <div ref={wrapRef} className={`relative inline-block ${className ?? ""}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={triggerLabel}
        onClick={() => {
          if (open) setOpen(false)
          else openMenuAt(0)
        }}
        onKeyDown={(e) => {
          if (!open && e.key === "ArrowDown") {
            e.preventDefault()
            openMenuAt(0)
          }
        }}
        className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded border border-control-border bg-surface px-2.5 text-sm font-medium text-ink hover:bg-surface-2"
      >
        {label}
      </button>
      {open ? (
        <MenuDropdown
          menuId={menuId}
          triggerLabel={triggerLabel}
          items={items}
          align={align}
          activeIndex={activeIndex}
          onBindRef={bindItemRef}
          onMove={moveFocus}
          onClose={closeAndRestore}
          onCloseLink={() => { setOpen(false) }}
        />
      ) : null}
    </div>
  )
}
