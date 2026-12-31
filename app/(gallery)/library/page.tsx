import { requirePage } from "../../_boundary/page-gate"
import { LibraryPageClient } from "../../../ui/library/LibraryPageClient"

export const runtime = "nodejs"

export default async function LibraryPage() {
  await requirePage()
  return <LibraryPageClient />
}
