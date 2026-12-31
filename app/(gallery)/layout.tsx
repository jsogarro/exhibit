import type { ReactNode } from "react"

import { requirePage } from "../_boundary/page-gate"
import { AppShell } from "../../ui/shell/AppShell"

export const runtime = "nodejs"

export default async function GalleryLayout({ children }: { readonly children: ReactNode }) {
  const principal = await requirePage()
  return <AppShell principal={principal}>{children}</AppShell>
}
