import { requirePage } from "../../../_boundary/page-gate"
import { AppearanceForm } from "../../../../ui/prefs/AppearanceForm"
import { SHELL_STRINGS } from "../../../../ui/strings/shell"

export const runtime = "nodejs"

export default async function AppearanceSettingsPage() {
  await requirePage()
  return (
    <section aria-labelledby="appearance-heading">
      <h1 id="appearance-heading" tabIndex={-1} className="m-0 text-xl font-semibold text-ink focus:outline-none">
        {SHELL_STRINGS.appearance.title}
      </h1>
      <AppearanceForm />
    </section>
  )
}
