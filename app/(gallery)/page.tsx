import { isLibraryEmpty, requirePage } from "../_boundary/page-gate"
import { RootSurface } from "../../ui/results/RootSurface"

export const runtime = "nodejs"

export default async function RootPage() {
  await requirePage()
  const initialEmptyLibrary = await isLibraryEmpty()
  return <RootSurface initialEmptyLibrary={initialEmptyLibrary} />
}
