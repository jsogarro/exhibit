"use client"

import { usePathname } from "next/navigation"

import { Menu, type MenuItem } from "../primitives/Menu"
import { QueryBox } from "../search/QueryBox"
import { PRODUCT_NAME, SHELL_STRINGS } from "../strings/shell"
import { useSlots, type TopbarBadgeSlot } from "./slot-types"

export interface TopBarProps {
  readonly queryInputRef: React.RefObject<HTMLInputElement | null>
  readonly showQueryBox: boolean
  readonly onOpenShortcuts: () => void
  readonly onNavigate: (url: string) => void
}

const PRIMARY_LINKS = [
  { href: "/", label: SHELL_STRINGS.nav.search },
  { href: "/chat", label: SHELL_STRINGS.nav.chat },
  { href: "/library", label: SHELL_STRINGS.nav.library },
] as const

function DesktopNav({
  pathname,
  topbarBadges,
  onOpenShortcuts,
}: {
  readonly pathname: string
  readonly topbarBadges: readonly TopbarBadgeSlot[]
  readonly onOpenShortcuts: () => void
}) {
  return (
    <>
      <nav aria-label={SHELL_STRINGS.nav.label} className="hidden items-center gap-1 md:flex">
        {PRIMARY_LINKS.map((link) => {
          const active = link.href === "/" ? pathname === "/" : pathname.startsWith(link.href)
          return (
            <a
              key={link.href}
              href={link.href}
              aria-current={active ? "page" : undefined}
              className={`inline-flex min-h-[34px] items-center rounded-pill px-3 text-sm font-medium ${
                active
                  ? "bg-surface text-ink shadow-sh-1"
                  : "text-muted hover:bg-surface-2 hover:text-ink"
              }`}
            >
              {link.label}
            </a>
          )
        })}
      </nav>

      <div className="hidden shrink-0 items-center gap-1.5 md:flex">
        <a
          href="/sources"
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {SHELL_STRINGS.nav.addPdfs}
        </a>
        {topbarBadges.map((badge) => (
          <div key={badge.id} className="inline-flex items-center">
            {badge.render()}
          </div>
        ))}
        <button
          type="button"
          onClick={onOpenShortcuts}
          aria-label={SHELL_STRINGS.shortcuts.triggerLabel}
          className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded border border-control-border bg-surface px-2 text-sm font-medium text-ink hover:bg-surface-2"
        >
          ?
        </button>
        <a
          href="/settings/appearance"
          aria-current={pathname.startsWith("/settings") ? "page" : undefined}
          className="inline-flex min-h-[34px] items-center rounded border border-control-border bg-surface px-3 text-sm font-medium text-ink hover:bg-surface-2"
        >
          {SHELL_STRINGS.nav.settings}
        </a>
      </div>
    </>
  )
}

export function TopBar({ queryInputRef, showQueryBox, onOpenShortcuts, onNavigate }: TopBarProps) {
  const pathname = usePathname() || "/"
  const slots = useSlots()

  const compactMenuItems: MenuItem[] = [
    ...PRIMARY_LINKS.map((l) => ({ id: l.href, label: l.label, href: l.href })),
    { id: "/sources", label: SHELL_STRINGS.nav.addPdfs, href: "/sources" },
    { id: "/settings/appearance", label: SHELL_STRINGS.nav.settings, href: "/settings/appearance" },
    { id: "shortcuts", label: SHELL_STRINGS.shortcuts.triggerLabel, onSelect: onOpenShortcuts },
  ]

  return (
    <header className="sticky top-0 z-30 flex min-h-[60px] w-full items-center gap-2 border-b border-hairline bg-canvas px-3 py-2 sm:gap-3 sm:px-4 md:gap-5 md:px-6">
      <a
        href="/"
        className="inline-flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center gap-2 rounded px-1 text-base font-semibold tracking-tight text-ink"
      >
        <span
          aria-hidden="true"
          className="inline-flex h-6 w-6 items-center justify-center rounded-sm bg-accent text-xs font-semibold text-on-accent"
        >
          E
        </span>
        <span className="sr-only sm:not-sr-only">{PRODUCT_NAME}</span>
      </a>

      {showQueryBox ? (
        <div className="min-w-0 flex-1">
          <QueryBox inputRef={queryInputRef} onNavigate={onNavigate} />
        </div>
      ) : (
        <div className="flex-1" />
      )}

      <DesktopNav
        pathname={pathname}
        topbarBadges={slots.topbarBadges}
        onOpenShortcuts={onOpenShortcuts}
      />

      <div className="shrink-0 md:hidden">
        <Menu
          label="Menu"
          triggerLabel={SHELL_STRINGS.nav.menuLabel}
          items={compactMenuItems}
          align="right"
        />
      </div>
    </header>
  )
}
