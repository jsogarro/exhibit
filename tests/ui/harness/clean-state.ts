import { expect, type Page } from "@playwright/test"

import { BANNED_COPY_STRINGS } from "../fixtures/base/seed"
import { runAxe } from "./axe"

export interface CollectedTelemetry {
  readonly cspViolations: string[]
  readonly nonSelfRequests: string[]
  readonly consoleErrors: string[]
  readonly reset: () => void
}

export interface MeasuredTarget {
  readonly id: string
  readonly tag: string
  readonly role: string | null
  readonly text: string
  readonly width: number
  readonly height: number
}

export interface CleanStateOptions {
  readonly ready?: string
  readonly telemetry?: CollectedTelemetry
  readonly allowMonospace?: boolean
}

const V1X_FORBIDDEN_CONTROLS = [
  "Share",
  "Coming soon",
  "API keys",
  "Billing",
  "Members and roles",
  "Export PPTX",
]

const INTERACTIVE_SELECTOR = [
  "button",
  '[role="button"]',
  "a[href]",
  "input",
  "select",
  "textarea",
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="radio"]',
  '[role="checkbox"]',
  '[role="slider"]',
  '[tabindex="0"]',
].join(", ")

export async function login(page: Page, tokenUrl: string): Promise<void> {
  await page.goto(tokenUrl, { waitUntil: "domcontentloaded" })
}

export async function collect(page: Page, allowedOrigin: string): Promise<CollectedTelemetry> {
  const cspViolations: string[] = []
  const nonSelfRequests: string[] = []
  const consoleErrors: string[] = []

  await page.addInitScript(() => {
    const win = window as unknown as { exhibitCspViolations?: string[] }
    win.exhibitCspViolations = []
    document.addEventListener("securitypolicyviolation", (e) => {
      win.exhibitCspViolations?.push(`${e.violatedDirective}: ${e.blockedURI}`)
    })
  })

  page.on("request", (req) => {
    const url = req.url()
    if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) return
    try {
      if (new URL(url).origin !== allowedOrigin) nonSelfRequests.push(url)
    } catch {
      nonSelfRequests.push(url)
    }
  })

  page.on("console", (msg) => {
    if (msg.type() !== "error") return
    const text = msg.text()
    if (/content security policy/i.test(text)) cspViolations.push(text)
    else consoleErrors.push(text)
  })

  return {
    cspViolations,
    nonSelfRequests,
    consoleErrors,
    reset() {
      cspViolations.length = 0
      nonSelfRequests.length = 0
      consoleErrors.length = 0
    },
  }
}

interface RawTarget extends MeasuredTarget {
  readonly display: string
  readonly visibility: string
  readonly pointerEvents: string
  readonly ariaHidden: boolean
  readonly inactiveSkip: boolean
  readonly hitOk: boolean
  readonly isInlineLink: boolean
}

function collectRawTargetsInPage(selector: string): RawTarget[] {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).map((el) => {
    const target = el.matches("label > input.sr-only") ? (el.parentElement ?? el) : el
    const rect = target.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    const cs = window.getComputedStyle(target)
    const label = target.getAttribute("aria-label") ?? target.textContent
    return {
      id: target.id || (target.getAttribute("data-testid") ?? ""),
      tag: target.tagName.toLowerCase(),
      role: target.getAttribute("role"),
      text: label.trim().slice(0, 60),
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
      display: cs.display,
      visibility: cs.visibility,
      pointerEvents: cs.pointerEvents,
      ariaHidden: Boolean(target.closest("[aria-hidden='true'], [hidden]")),
      inactiveSkip: el.classList.contains("skip-link") && document.activeElement !== el,
      hitOk: Boolean(hit && (target.contains(hit) || hit.contains(target))),
      isInlineLink:
        target.tagName === "A" &&
        Array.from(target.parentElement?.childNodes ?? []).some(
          (n) => n.nodeType === Node.TEXT_NODE && Boolean(n.textContent?.trim()),
        ),
    }
  })
}

function isCountedTarget(row: RawTarget): boolean {
  if (row.display === "none" || row.visibility === "hidden" || row.pointerEvents === "none") return false
  if (row.ariaHidden || row.inactiveSkip || row.isInlineLink) return false
  if (row.width === 0 && row.height === 0) return false
  return row.hitOk
}

export async function pointerTargets(page: Page): Promise<readonly MeasuredTarget[]> {
  const raw = await page.evaluate(collectRawTargetsInPage, INTERACTIVE_SELECTOR)
  return raw.filter(isCountedTarget).map(({ id, tag, role, text, width, height }) => ({
    id,
    tag,
    role,
    text,
    width,
    height,
  }))
}

export async function focusRing(page: Page): Promise<{ readonly outlineStyle: string; readonly outlineWidthPx: number }> {
  const info = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null
    if (!active) return { outlineStyle: "none", outlineWidthPx: 0 }
    const cs = window.getComputedStyle(active)
    return { outlineStyle: cs.outlineStyle, outlineWidthPx: Number.parseFloat(cs.outlineWidth) || 0 }
  })
  expect(info.outlineStyle, "focused element must have a visible outline").not.toBe("none")
  expect(info.outlineWidthPx, "focused element outline width must be >= 2 px").toBeGreaterThanOrEqual(2)
  return info
}

async function scanDomInvariants(page: Page, allowMonospace: boolean) {
  return page.evaluate(
    ({ forbiddenControls, allowMono }) => {
      const findMono = (): string[] => {
        if (allowMono || window.location.pathname.startsWith("/settings")) return []
        for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
          const cs = window.getComputedStyle(el)
          const text = el.textContent.trim()
          if (!text || cs.display === "none" || cs.visibility === "hidden") continue
          if (/\b(?:monospace|mono|menlo|consolas|courier)\b/i.test(cs.fontFamily)) {
            return [`${el.tagName.toLowerCase()}: "${text.slice(0, 30)}" (${cs.fontFamily})`]
          }
        }
        return []
      }

      const forbiddenSet = new Set(forbiddenControls.map((s) => s.toLowerCase()))
      const forbiddenHits = Array.from(
        document.querySelectorAll<HTMLElement>("button, a, [role='button'], [role='menuitem']"),
      )
        .map((el) => (el.getAttribute("aria-label") ?? el.textContent).trim())
        .filter((label) => forbiddenSet.has(label.toLowerCase()))

      return {
        embedded: document.querySelectorAll("iframe, embed, object").length,
        monoOffenders: findMono(),
        forbiddenHits,
        bodyText: document.body.textContent,
        overflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        domCsp: (window as unknown as { exhibitCspViolations?: string[] }).exhibitCspViolations ?? [],
      }
    },
    { forbiddenControls: V1X_FORBIDDEN_CONTROLS, allowMono: allowMonospace },
  )
}

export async function expectCleanState(
  page: Page,
  stateId: string,
  options: CleanStateOptions = {},
): Promise<void> {
  if (options.ready) {
    await page.locator(options.ready).first().waitFor({ state: "visible", timeout: 10_000 })
  }

  const axeRes = await runAxe(page)
  expect(
    axeRes.violations,
    `[${stateId}] axe violations:\n${axeRes.violations.map((v) => `${v.id}: ${v.help} (${String(v.nodes.length)} nodes)`).join("\n")}`,
  ).toEqual([])

  const scan = await scanDomInvariants(page, Boolean(options.allowMonospace))
  expect(scan.embedded, `[${stateId}] UI-28 forbids iframe/embed/object`).toBe(0)
  expect(scan.monoOffenders, `[${stateId}] UI-55 allows monospace only under Settings`).toEqual([])
  expect(scan.forbiddenHits, `[${stateId}] v1.x/Share controls must not render`).toEqual([])
  expect(scan.domCsp, `[${stateId}] CSP violations detected`).toEqual([])

  if (options.telemetry) {
    expect(options.telemetry.cspViolations, `[${stateId}] console CSP violations`).toEqual([])
    expect(options.telemetry.nonSelfRequests, `[${stateId}] non-self requests`).toEqual([])
  }

  const lowerBody = scan.bodyText.toLowerCase()
  for (const banned of BANNED_COPY_STRINGS) {
    expect(lowerBody.includes(banned.toLowerCase()), `[${stateId}] banned copy "${banned}" rendered`).toBe(false)
  }

  const viewport = page.viewportSize()
  if (viewport && viewport.width <= 420) {
    expect(scan.overflowPx, `[${stateId}] horizontal overflow at ${String(viewport.width)} px`).toBeLessThanOrEqual(1)
  }

  const tooSmall = (await pointerTargets(page)).filter((t) => t.width < 24 || t.height < 24)
  expect(tooSmall, `[${stateId}] interactive targets under 24x24 px: ${JSON.stringify(tooSmall)}`).toEqual([])
}
