import { cookies, headers } from "next/headers"
import type { ReactNode } from "react"

import { parseThemePref, THEME_COOKIE_NAME, themeClassForHtml } from "../ui/prefs/theme"
import "./styles.css"

export default async function RootLayout({ children }: { readonly children: ReactNode }) {
  const hdrs = await headers()
  const nonce = hdrs.get("x-nonce") ?? undefined
  const cookieStore = await cookies()
  const themePref = parseThemePref(cookieStore.get(THEME_COOKIE_NAME)?.value)
  const themeClass = themeClassForHtml(themePref)

  return (
    <html lang="en" className={themeClass} data-nonce={nonce ? "present" : "absent"}>
      <body>{children}</body>
    </html>
  )
}
