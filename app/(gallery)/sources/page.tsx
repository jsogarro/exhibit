import { requirePage } from "../../_boundary/page-gate"
import { SourcesPageClient } from "../../../ui/sources/SourcesPageClient"

export const runtime = "nodejs"

export default async function SourcesPage() {
  await requirePage()
  return <SourcesPageClient />
}
