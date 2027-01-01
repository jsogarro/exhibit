interface SavedScroll {
  readonly x: number
  readonly y: number
  readonly containers: readonly { readonly el: HTMLElement; readonly top: number; readonly left: number }[]
}

let opener: HTMLElement | null = null
let savedScroll: SavedScroll | null = null

function captureScroll(element: HTMLElement | null): SavedScroll | null {
  if (typeof window === "undefined") return null
  const containers: { readonly el: HTMLElement; readonly top: number; readonly left: number }[] = []
  let node = element?.parentElement ?? null
  while (node && node !== document.body && node !== document.documentElement) {
    if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) {
      containers.push({ el: node, top: node.scrollTop, left: node.scrollLeft })
    }
    node = node.parentElement
  }
  return { x: window.scrollX, y: window.scrollY, containers }
}

function applySavedScroll(scroll: SavedScroll | null): void {
  if (!scroll || typeof window === "undefined") return
  for (const item of scroll.containers) {
    if (item.el.isConnected) {
      item.el.scrollTop = item.top
      item.el.scrollLeft = item.left
    }
  }
  if (typeof window.scrollTo === "function") {
    window.scrollTo(scroll.x, scroll.y)
  }
}

export function rememberOpener(element: HTMLElement | null) {
  opener = element
  savedScroll = element ? captureScroll(element) : null
}

export function restoreOpener(focusCard: (id: string) => boolean) {
  const element = opener
  const scroll = savedScroll
  opener = null
  savedScroll = null
  if (element?.isConnected) {
    const id = element.matches('[role="gridcell"]') ? element.dataset.itemId : null
    if (id && focusCard(id)) {
      applySavedScroll(scroll)
      return
    }
    element.focus({ preventScroll: Boolean(scroll) })
    applySavedScroll(scroll)
    return
  }
  document.querySelector<HTMLElement>("main")?.focus()
}

export function closeMethod(origin: unknown) {
  return origin === "url" ? "replace" : "back"
}

type Bounds = Pick<DOMRect, "x" | "y" | "width" | "height">

export function motionFrames(from: Bounds, to: Bounds): Keyframe[] {
  const shift = "translate(" + String(from.x - to.x) + "px, " + String(from.y - to.y) + "px)"
  const scale = "scale(" + String(from.width / to.width) + ", " + String(from.height / to.height) + ")"
  return [{ transformOrigin: "top left", transform: shift + " " + scale }, { transformOrigin: "top left", transform: "none" }]
}

export function animateDialog(dialog: HTMLDialogElement, closing: boolean) {
  if (!opener?.isConnected || matchMedia("(prefers-reduced-motion: reduce)").matches) return
  const frames = motionFrames(opener.getBoundingClientRect(), dialog.getBoundingClientRect())
  return dialog.animate(closing ? frames.toReversed() : frames, { duration: 180, easing: "ease-out" })
}
