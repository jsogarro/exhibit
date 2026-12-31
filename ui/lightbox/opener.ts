let opener: HTMLElement | null = null

export function rememberOpener(element: HTMLElement | null) {
  opener = element
}

export function restoreOpener(focusCard: (id: string) => boolean) {
  const element = opener
  opener = null
  if (element?.isConnected) {
    const id = element.matches('[role="gridcell"]') ? element.dataset.itemId : null
    if (id && focusCard(id)) return
    element.focus()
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
