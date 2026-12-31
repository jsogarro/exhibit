export type ThemePref = "system" | "light" | "dark"

export const THEME_COOKIE_NAME = "theme"
const THEME_EVENT = "exhibit:theme-pref-changed"

export function parseThemePref(raw: string | undefined | null): ThemePref {
  if (raw === "light" || raw === "dark" || raw === "system") {
    return raw
  }
  return "system"
}

export function themeClassForHtml(pref: ThemePref): string | undefined {
  if (pref === "dark") return "dark"
  if (pref === "light") return "light"
  return undefined
}

export function applyThemePreference(pref: ThemePref): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  root.classList.remove("light", "dark")
  const cls = themeClassForHtml(pref)
  if (cls) {
    root.classList.add(cls)
  }
  const maxAge = 60 * 60 * 24 * 365
  const cookieValue = `${THEME_COOKIE_NAME}=${pref}; Path=/; Max-Age=${String(maxAge)}; SameSite=Strict`
  Reflect.set(document, "cookie", cookieValue)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: pref }))
  }
}

export function readClientThemePreference(): ThemePref {
  if (typeof document === "undefined") return "system"
  for (const part of document.cookie.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key === THEME_COOKIE_NAME) {
      return parseThemePref(part.slice(idx + 1).trim())
    }
  }
  return "system"
}

export function subscribeThemePreference(onChange: () => void): () => void {
  if (typeof window !== "undefined") {
    window.addEventListener(THEME_EVENT, onChange)
  }
  return () => {
    if (typeof window !== "undefined") {
      window.removeEventListener(THEME_EVENT, onChange)
    }
  }
}
