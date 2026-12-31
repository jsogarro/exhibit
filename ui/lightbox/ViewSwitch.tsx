import { useId } from "react"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import type { UrlParams } from "../url/params"

export type View = NonNullable<UrlParams["v"]>
export function ViewSwitch({ view, change }: { view: View; change: (view: View) => void }) {
  const group = useId()
  return <div role="radiogroup" aria-label="Item view" className="flex flex-wrap gap-1 rounded border border-control-border bg-canvas-sunk p-1">
    {(["crop", "redraw", "page"] as const).map(value => <label key={value}
      className={"relative inline-flex min-h-11 flex-1 items-center justify-center rounded px-2 text-center text-sm " + (view === value ? "bg-surface font-semibold shadow-sh-1" : "text-muted")}>
      <input type="radio" className="absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none rounded"
        name={group} checked={view === value} onChange={() => { change(value) }} />
      {words[value]}
    </label>)}
  </div>
}
