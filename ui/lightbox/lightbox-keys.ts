import { isEditableElement, ownsKey, routeKey } from "../keyboard/route-key"

import { G_SEQUENCE_WINDOW_MS } from "../keyboard/shortcuts"

export function suppressGoSequence(sequence: { current: number }, key: string, now: number) {
  const within = sequence.current > 0 && now - sequence.current <= G_SEQUENCE_WINDOW_MS
  const prefix = key.toLowerCase() === "g"
  Object.assign(sequence, { current: prefix ? now : 0 })
  return prefix || (within && key.toLowerCase() === "l")
}

const commands = {
  j: "next", "]": "next", k: "previous", "[": "previous", p: "page", r: "redraw",
  "+": "in", "=": "in", "-": "out", "0": "reset", o: "pdf", c: "image", l: "link", " ": "collect",
} as const

export function lightboxKey(event: KeyboardEvent, target: HTMLElement) {
  const role = target.getAttribute("role")
  const editable = isEditableElement(target) || !!target.closest('[contenteditable]:not([contenteditable=false]), [role=spinbutton]')
  const stage = target.closest<HTMLElement>("[data-zoom-stage]")
  const ctx = {
    targetTag: target.tagName, targetRole: role, isTextField: editable, isInteractive: false,
    inGrid: false, modalOpen: true, inStage: target === stage,
    stageZoomPercent: Number(stage?.dataset.zoomPercent ?? 100), shortcutsEnabled: true,
  }
  const route = routeKey(event, ctx)
  if (ownsKey({ tagName: target.tagName, role, isTextField: editable }, event.key)) return null
  if (route === "widget" || event.ctrlKey || event.metaKey || event.altKey) return null
  if (route === "stage-pan") return "pan"
  if (target !== stage && !target.matches("dialog, [data-lightbox-body], [data-edition-strip]")) return null
  if (event.key.startsWith("Arrow")) return "tab-key"
  const key = event.key.toLowerCase()
  return Object.hasOwn(commands, key) ? commands[key as keyof typeof commands] : null
}
