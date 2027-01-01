import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { PageView } from "../page/PageView"
import { Redraw } from "../plotly/Redraw"
import { Dialog } from "../primitives/Dialog"
import { useToast } from "../primitives/Toast"
import { useSlots } from "../shell/slot-types"
import { LIGHTBOX_STRINGS as words } from "../strings/lightbox"
import { ActionBar, pdfHref } from "./ActionBar"
import { buttonClass, itemPath, useItemResource, type Figures, type Item } from "./api"
import { copyImage, copyLink } from "./copy"
import { DetailsRail, isItemTab, type ItemTab } from "./DetailsRail"
import { lightboxKey, suppressGoSequence } from "./lightbox-keys"
import { itemOrder, lightboxHref, nextView, replaceLightbox, selectItem } from "./navigation"
import { animateDialog } from "./opener"
import { LoadingItem, Superseded } from "./states"
import { ViewSwitch, type View } from "./ViewSwitch"
import { panStage, zoomStep } from "./zoom"
import { ZoomStage } from "./ZoomStage"

function trapTab(event: KeyboardEvent, dialog: HTMLDialogElement) {
  if (event.key !== "Tab") return
  const all = dialog.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),[tabindex="0"]')
  const stops = Array.from(all).filter(el => el.tabIndex >= 0 && el.getClientRects().length)
  if (stops.length === 0) {
    event.preventDefault()
    ;(dialog.querySelector<HTMLElement>("[data-lightbox-body]") ?? dialog).focus()
    return
  }
  const first = stops[0]
  const last = stops.at(-1) ?? first
  let active: HTMLElement | null = null
  if (document.activeElement instanceof HTMLElement) active = document.activeElement
  else if (event.target instanceof HTMLElement) active = event.target
  if (!active || !dialog.contains(active)) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target.focus()
    return
  }
  const pastLast = active === last || Boolean(last.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)
  const beforeFirst = active === first || Boolean(first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_PRECEDING)
  const shouldWrap = event.shiftKey ? beforeFirst : pastLast
  if (shouldWrap) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target.focus()
  }
}

function releaseStageFocus(target: HTMLElement) {
  if (target.matches("[data-zoom-stage]")) {
    target.closest("dialog")?.querySelector<HTMLElement>("[data-lightbox-body]")?.focus({ preventScroll: true })
  }
}

function useModalBody(body: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const container = body.current
    if (!container) return
    const dialog = container.closest("dialog")
    if (!dialog) return
    // showModal chooses its initial focus before the first animation frame.
    container.setAttribute("autofocus", "")
    dialog.setAttribute("aria-modal", "true")
    const trap = (event: KeyboardEvent) => {
      trapTab(event, dialog)
      if (!(event.target instanceof HTMLElement) || event.target.closest("dialog") !== dialog) return
      const command = lightboxKey(event, event.target)
      if (command !== "next" && command !== "previous") return
      event.preventDefault()
      const params = new URLSearchParams(location.search)
      const order = itemOrder()
      const index = order.indexOf(params.get("ed") ?? params.get("item") ?? "")
      const next = index >= 0 && order[index + (command === "next" ? 1 : -1)]
      if (next) {
        body.current?.focus({ preventScroll: true })
        selectItem(next)
      }
    }
    dialog.addEventListener("keydown", trap)
    const frame = requestAnimationFrame(() => {
      animateDialog(dialog, false)
    })
    return () => {
      cancelAnimationFrame(frame)
      dialog.removeEventListener("keydown", trap)
    }
  }, [body])
}

interface ViewProps { id: string; view: View; tab: string; version?: string; close: () => void }

function useItemTitle(item: Item) {
  useEffect(() => {
    const original = document.title
    document.title = [item.title, item.documentTitle, "Exhibit"].join(" · ")
    return () => { document.title = original }
  }, [item])
}

function ResultNavigation({ index, total, move }: { index: number; total: number; move: (delta: number) => void }) {
  if (index < 0) return null
  return <div className="mb-2 flex items-center gap-2 text-sm">
    <button type="button" className={buttonClass} disabled={index === 0} onClick={() => { move(-1) }}>Previous</button>
    <span>Result {index + 1} of {total}</span>
    <button type="button" className={buttonClass} disabled={index === total - 1} onClick={() => { move(1) }}>Next</button>
  </div>
}

interface StageCommands {
  item: Item
  view: View
  active: ItemTab | null
  change: (next: View) => void
  percent: number
  zoom: (next: number) => void
}

function useStageCommands({ item, view, active, change, percent, zoom }: StageCommands) {
  const { collect } = useSlots()
  const toast = useToast()
  const prefix = useRef(0)
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !(event.target instanceof HTMLElement)) return
    const targetEl = event.target
    const dialog = targetEl.closest("dialog.item-lightbox")
    if (!dialog || dialog !== targetEl.closest("dialog")) return
    if (!event.metaKey && !event.ctrlKey && suppressGoSequence(prefix, event.key, Date.now())) return
    const command = lightboxKey(event, targetEl)
    if (!command) return
    if (command === "tab-key") { active?.keys?.(event, item); return }
    event.preventDefault()
    switch (command) {
      case "pan": panStage(targetEl, event.key); break
      case "next":
      case "previous": break
      case "page":
      case "redraw":
        releaseStageFocus(targetEl)
        change(nextView(view, command))
        break
      case "pdf": window.open(pdfHref(item), "_blank", "noopener,noreferrer"); break
      case "image": void copyImage(item, toast.show); break
      case "link": void copyLink(toast.show); break
      case "collect": collect?.toggle(item.itemId); break
      case "in":
      case "out":
      case "reset":
        if (view === "redraw") dialog.querySelector<HTMLButtonElement>('[data-plot-action="' + command + '"]')?.click()
        else zoom(zoomStep(percent, command))
    }
  }
  useLayoutEffect(() => {
    const dialog = document.querySelector<HTMLDialogElement>("dialog.item-lightbox")
    dialog?.addEventListener("keydown", onKey)
    return () => { dialog?.removeEventListener("keydown", onKey) }
  })
}

function ItemBody({ item, view, tab }: Omit<ViewProps, "id" | "close"> & { item: Item }) {
  const version = new URLSearchParams({ version: item.itemVersionId })
  const data = useItemResource<Figures>(itemPath(item.itemId, "/data", version))?.value
  const [percent, zoom] = useState(100)
  const [target, setTarget] = useState("")
  const [sheet, setSheet] = useState(false)
  const { lightboxTabs } = useSlots()
  const slot = (lightboxTabs as readonly (ItemTab | typeof lightboxTabs[number])[]).find(entry => entry.id === tab)
  const active = slot && isItemTab(slot) ? slot : null
  const order = itemOrder()
  const index = order.indexOf(item.itemId)
  const move = (offset: number) => {
    const next = index >= 0 && order[index + offset]
    if (next) selectItem(next)
  }
  const change = (next: View) => {
    setTarget("")
    replaceLightbox({ v: next })
  }
  const source = (query: string) => {
    setSheet(false)
    setTarget(query)
    replaceLightbox({ v: "page" })
  }
  useItemTitle(item)
  useStageCommands({ item, view, active, change, percent, zoom })
  return <>
    {item.supersededBy && <Superseded href={lightboxHref({ item: item.itemId, version: item.supersededBy, ed: undefined })} />}
    <div className="grid min-w-0 items-start gap-5 min-[701px]:grid-cols-[minmax(0,1fr)_minmax(240px,32%)]">
      <div className="min-w-0">
        <ResultNavigation index={index} total={order.length} move={move} />
        <ViewSwitch view={view} change={change} />
        <div className="mt-3 min-w-0">
          {view === "page" && <PageView item={item} target={target} />}
          {view === "redraw" && <Redraw item={item} data={data} open={source} />}
          {view === "crop" && <ZoomStage item={item} percent={percent} zoom={zoom} />}
        </div>
        {active?.Below && <active.Below item={item} />}
        <ActionBar item={item} hasCells={!!data?.table?.cells.length} />
      </div>
      <button type="button" className={buttonClass + " min-[701px]:hidden"} aria-expanded={sheet} onClick={() => { setSheet(!sheet) }}>{words.details}</button>
      <div className="lightbox-rail min-w-0 min-[701px]:border-l min-[701px]:border-hairline min-[701px]:pl-5" data-expanded={sheet}>
        <DetailsRail item={item} data={data} tab={tab} setTab={id => { replaceLightbox({ tab: id }) }} open={source}
          href={id => lightboxHref({ item: id, ed: undefined, version: undefined })} navigate={selectItem} />
      </div>
    </div>
  </>
}

export function Lightbox({ id, view, tab, version: propVersion, close }: ViewProps) {
  const version = propVersion ?? (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("version"))
  const result = useItemResource<Item>(itemPath(id, "", version?.startsWith("itv_") ? new URLSearchParams({ version }) : undefined))
  const body = useRef<HTMLDivElement>(null)
  const closing = useRef(false)
  useModalBody(body)
  const finish = useCallback(() => {
    if (closing.current) return
    closing.current = true
    const dialog = body.current?.closest("dialog")
    const animation = dialog && animateDialog(dialog, true)
    if (animation) void animation.finished.then(close, close)
    else close()
  }, [close])
  let content = <LoadingItem />
  if (result?.value) content = <ItemBody key={result.value.itemVersionId} item={result.value} view={view} tab={tab} />
  else if (result?.status) content = <p>{result.status === 404 ? words.gone : words.unavailable}</p>
  return <Dialog open title={result?.value?.title ?? "Item"} onClose={finish} className="item-lightbox" testId="lightbox">
    <div ref={body} data-lightbox-body="" tabIndex={-1} className="rounded">
      {content}
    </div>
  </Dialog>
}
