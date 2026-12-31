import { requirePage } from "../../_boundary/page-gate"

export default async function ForeignWorkspaceProbePage() {
  await requirePage({ expectedWorkspaceId: "ws_01ZZZZZZZZZZZZZZZZZZZZZZ" })
  return (
    <main>
      <p>FOREIGN_FIXTURE_SENTINEL_9b1c22</p>
    </main>
  )
}
