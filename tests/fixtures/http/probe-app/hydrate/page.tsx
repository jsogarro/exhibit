import { requirePage } from "../../_boundary/page-gate"
import { HydrateButton } from "./HydrateButton"

export default async function HydrateProbePage() {
  await requirePage()
  return (
    <main>
      <h1>Hydrate Probe</h1>
      <HydrateButton />
    </main>
  )
}
