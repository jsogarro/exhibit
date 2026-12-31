import { redirect } from "next/navigation"

import { requirePage } from "../../../_boundary/page-gate"

export const runtime = "nodejs"

export default async function LibraryTrashPage() {
  await requirePage()
  redirect("/library?tab=trash")
}
