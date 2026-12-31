"use client"

import { Dialog } from "../primitives/Dialog"
import { SHELL_STRINGS } from "../strings/shell"

interface ShortcutRow {
  readonly keys: readonly string[]
  readonly label: string
}

const GLOBAL_ROWS: readonly ShortcutRow[] = [
  { keys: ["/"], label: SHELL_STRINGS.shortcuts.rows.focusQuery },
  { keys: ["Enter"], label: SHELL_STRINGS.shortcuts.rows.runMode },
  { keys: ["Esc"], label: SHELL_STRINGS.shortcuts.rows.esc },
  { keys: ["F6"], label: SHELL_STRINGS.shortcuts.rows.f6 },
  { keys: ["G", "H"], label: SHELL_STRINGS.shortcuts.rows.goHome },
  { keys: ["G", "L"], label: SHELL_STRINGS.shortcuts.rows.goLibrary },
  { keys: ["G", "S"], label: SHELL_STRINGS.shortcuts.rows.goSources },
  { keys: ["?"], label: SHELL_STRINGS.shortcuts.rows.openSheet },
]

const RESULTS_ROWS: readonly ShortcutRow[] = [
  { keys: ["↑", "↓", "←", "→"], label: SHELL_STRINGS.shortcuts.rows.gridMove },
  { keys: ["Enter"], label: SHELL_STRINGS.shortcuts.rows.cardOpen },
]

const LIGHTBOX_ROWS: readonly ShortcutRow[] = [
  { keys: ["J", "K"], label: SHELL_STRINGS.shortcuts.rows.nextPrev },
  { keys: ["P"], label: SHELL_STRINGS.shortcuts.rows.togglePage },
  { keys: ["R"], label: SHELL_STRINGS.shortcuts.rows.toggleRedraw },
  { keys: ["+", "-", "0"], label: SHELL_STRINGS.shortcuts.rows.zoom },
  { keys: ["O"], label: SHELL_STRINGS.shortcuts.rows.openPdf },
  { keys: ["C"], label: SHELL_STRINGS.shortcuts.rows.copyImage },
  { keys: ["L"], label: SHELL_STRINGS.shortcuts.rows.copyLink },
]

function ShortcutGroup({ heading, rows }: { readonly heading: string; readonly rows: readonly ShortcutRow[] }) {
  return (
    <section className="mb-4 last:mb-0">
      <h3 className="mb-2 text-sm font-semibold text-ink-2">{heading}</h3>
      <dl className="m-0 divide-y divide-hairline">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-4 py-2 text-sm">
            <dt className="text-ink-2">{row.label}</dt>
            <dd className="m-0 flex shrink-0 items-center gap-1">
              {row.keys.map((k) => (
                <kbd
                  key={k}
                  className="inline-flex min-w-[22px] items-center justify-center rounded-sm border border-hairline-strong bg-canvas-sunk px-1.5 py-0.5 font-sans text-xs font-medium text-ink"
                >
                  {k}
                </kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export interface ShortcutSheetProps {
  readonly open: boolean
  readonly onClose: () => void
}

export function ShortcutSheet({ open, onClose }: ShortcutSheetProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={SHELL_STRINGS.shortcuts.title}
      testId="shortcut-sheet"
    >
      <ShortcutGroup heading={SHELL_STRINGS.shortcuts.groups.global} rows={GLOBAL_ROWS} />
      <ShortcutGroup heading={SHELL_STRINGS.shortcuts.groups.results} rows={RESULTS_ROWS} />
      <ShortcutGroup heading={SHELL_STRINGS.shortcuts.groups.lightbox} rows={LIGHTBOX_ROWS} />
    </Dialog>
  )
}
