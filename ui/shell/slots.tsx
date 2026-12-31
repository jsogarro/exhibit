"use client"

// Append-only shell slot registrations. Only ui/shell/AppShell.tsx may import this file.
import { focusResults } from "../results/focus"
import { LightboxHost } from "../lightbox/LightboxHost"
import type { ShellSlots } from "./slot-types"

export const SHELL_SLOTS: ShellSlots = {
  overlays: [{ id: "lightbox", render: () => <LightboxHost /> }],
  rootViews: { ask: null },
  topbarBadges: [],
  inputAccessories: [],
  lightboxTabs: [],
  resultsToolbarActions: [],
  readAloud: null,
  collect: null,
  cardBadges: [],
  askSubmit: null,
  resultsFocus: focusResults,
}
