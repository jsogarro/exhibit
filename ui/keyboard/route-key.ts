export interface KeyEventLike {
  readonly key: string
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
}

export interface KeyTargetLike {
  readonly tagName: string
  readonly role: string | null
  readonly isTextField: boolean
}

export interface KeyContext {
  readonly targetTag: string
  readonly targetRole: string | null
  readonly isTextField: boolean
  readonly isInteractive: boolean
  readonly modalOpen: boolean
  readonly inGrid: boolean
  readonly inStage: boolean
  readonly stageZoomPercent: number
  readonly shortcutsEnabled: boolean
}

export type KeyRoute = "pass" | "widget" | "stage-pan" | "global"

const ARROW_WIDGET_ROLES = new Set([
  "tab",
  "radio",
  "radiogroup",
  "listbox",
  "option",
  "menu",
  "menuitem",
  "grid",
  "gridcell",
])

const SPACE_ENTER_ROLES = new Set([
  "button",
  "link",
  "radio",
  "tab",
  "checkbox",
  "menuitem",
  "switch",
])

const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"])

export function isEditableElement(el: EventTarget | null): boolean {
  if (!el || typeof el !== "object") return false
  const node = el as {
    readonly tagName?: string
    readonly isContentEditable?: boolean
    readonly getAttribute?: (name: string) => string | null
  }
  const tag = (node.tagName ?? "").toUpperCase()
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || node.isContentEditable) {
    return true
  }
  const role = node.getAttribute?.("role")
  return role === "textbox" || role === "searchbox" || role === "combobox"
}

export function ownsKey(target: KeyTargetLike, key: string): boolean {
  if (target.isTextField && (key.length === 1 || key === "Backspace" || key === "Delete" || ARROW_KEYS.has(key))) {
    return true
  }
  const tag = target.tagName.toUpperCase()
  const role = target.role?.toLowerCase() ?? null
  if (key === " " || key === "Enter") {
    return tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || (role !== null && SPACE_ENTER_ROLES.has(role))
  }
  return ARROW_KEYS.has(key) && role !== null && ARROW_WIDGET_ROLES.has(role)
}

function routeModifiedKey(event: KeyEventLike, ctx: KeyContext): KeyRoute {
  if (event.ctrlKey && !event.metaKey && !event.altKey && ctx.inGrid && (event.key === "Home" || event.key === "End")) {
    return "widget"
  }
  return "pass"
}

function routeArrowKey(ctx: KeyContext): KeyRoute {
  const role = ctx.targetRole?.toLowerCase() ?? null
  if (role !== null && ARROW_WIDGET_ROLES.has(role)) {
    return "widget"
  }
  return ctx.inStage && ctx.stageZoomPercent > 100 ? "stage-pan" : "pass"
}

export function routeKey(event: KeyEventLike, ctx: KeyContext): KeyRoute {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return routeModifiedKey(event, ctx)
  }
  if (ARROW_KEYS.has(event.key)) {
    return routeArrowKey(ctx)
  }
  if (ownsKey({ tagName: ctx.targetTag, role: ctx.targetRole, isTextField: ctx.isTextField }, event.key)) {
    return "pass"
  }
  if (!ctx.shortcutsEnabled) return "pass"
  if (event.key === "?") return "global"
  if (ctx.modalOpen) return "pass"
  return event.key === "/" || event.key === "g" || event.key === "G" ? "global" : "pass"
}
