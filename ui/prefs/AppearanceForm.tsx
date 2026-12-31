"use client"

import { useEffect, useSyncExternalStore } from "react"

import { Segmented } from "../primitives/Segmented"
import { SHELL_STRINGS } from "../strings/shell"
import { useShortcutsEnabled } from "./shortcuts"
import {
  applyThemePreference,
  readClientThemePreference,
  subscribeThemePreference,
  type ThemePref,
} from "./theme"

const DEFAULT_THEME: ThemePref = "system"

export function AppearanceForm() {
  const theme = useSyncExternalStore(
    subscribeThemePreference,
    readClientThemePreference,
    () => DEFAULT_THEME,
  )
  const [shortcutsEnabled, setShortcutsEnabled] = useShortcutsEnabled()

  useEffect(() => {
    document.title = `${SHELL_STRINGS.appearance.title} · ${SHELL_STRINGS.productName}`
  }, [])

  return (
    <div className="mt-6 flex max-w-xl flex-col gap-6">
      <section className="rounded-lg border border-hairline bg-surface p-5 shadow-sh-1">
        <h2 className="m-0 text-base font-semibold text-ink">{SHELL_STRINGS.appearance.themeHeading}</h2>
        <p className="mb-4 mt-1 text-sm text-muted">{SHELL_STRINGS.appearance.themeDescription}</p>
        <Segmented<ThemePref>
          label={SHELL_STRINGS.appearance.themeHeading}
          value={theme}
          onChange={applyThemePreference}
          options={[
            { value: "light", label: SHELL_STRINGS.appearance.themeLight },
            { value: "dark", label: SHELL_STRINGS.appearance.themeDark },
            { value: "system", label: SHELL_STRINGS.appearance.themeSystem },
          ]}
        />
      </section>

      <section className="rounded-lg border border-hairline bg-surface p-5 shadow-sh-1">
        <h2 className="m-0 text-base font-semibold text-ink">{SHELL_STRINGS.appearance.shortcutsHeading}</h2>
        <p className="mb-4 mt-1 text-sm text-muted">{SHELL_STRINGS.appearance.shortcutsDescription}</p>
        <Segmented<"on" | "off">
          label={SHELL_STRINGS.appearance.shortcutsHeading}
          value={shortcutsEnabled ? "on" : "off"}
          onChange={(next) => {
            setShortcutsEnabled(next === "on")
          }}
          options={[
            { value: "on", label: SHELL_STRINGS.appearance.shortcutsOn },
            { value: "off", label: SHELL_STRINGS.appearance.shortcutsOff },
          ]}
        />
        <p className="mb-0 mt-4 text-xs text-muted">{SHELL_STRINGS.appearance.motionNote}</p>
      </section>
    </div>
  )
}
