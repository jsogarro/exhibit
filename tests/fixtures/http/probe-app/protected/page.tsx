import { requirePage } from "../../_boundary/page-gate"

export default async function ProtectedProbePage() {
  const principal = await requirePage()
  return (
    <main>
      <h1>Protected Probe</h1>
      <p>PROTECTED_FIXTURE_SENTINEL_7f3a91</p>
      <p data-user-id={principal.user.id}>{principal.workspace.slug}</p>
    </main>
  )
}
