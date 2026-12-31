import { existsSync, readFileSync } from "node:fs"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

const TOKENS_PATH = path.join(process.cwd(), "ui/tokens.css")

function srgbChannel(byte: number): number {
  const s = byte / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function parseHexLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, "")
  const full = clean.length === 3 ? clean.split("").map((c) => `${c}${c}`).join("") : clean
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    throw new Error(`Unsupported color token value: ${hex}`)
  }
  const n = Number.parseInt(full, 16)
  const r = srgbChannel((n >> 16) & 255)
  const g = srgbChannel((n >> 8) & 255)
  const b = srgbChannel(n & 255)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = parseHexLuminance(fg)
  const l2 = parseHexLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function parseVarsFromBody(body: string): Record<string, string> {
  const vars: Record<string, string> = {}
  const cleaned = body.replace(/\/\*[\s\S]*?\*\//g, "")
  for (const m of cleaned.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]] = m[2].trim()
  }
  return vars
}

function extractThemeBlocks(css: string): {
  readonly light: Record<string, string>
  readonly dark: Record<string, string>
  readonly mediaDark: Record<string, string>
} {
  const rootMatch = /:root\s*\{([^}]*)\}/.exec(css)
  const darkMatch = /\.dark\s*\{([^}]*)\}/.exec(css)
  const mediaMatch = /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)\s*\{\s*:root:not\(\.light\)\s*\{([^}]*)\}\s*\}/.exec(css)
  return {
    light: rootMatch ? parseVarsFromBody(rootMatch[1]) : {},
    dark: darkMatch ? parseVarsFromBody(darkMatch[1]) : {},
    mediaDark: mediaMatch ? parseVarsFromBody(mediaMatch[1]) : {},
  }
}

interface ContrastPair {
  readonly fg: string
  readonly bg: string
  readonly min: number
}

const CORE_PAIRS: readonly ContrastPair[] = [
  // Text tokens on every canvas / surface
  { fg: "--ink", bg: "--canvas", min: 4.5 },
  { fg: "--ink", bg: "--canvas-sunk", min: 4.5 },
  { fg: "--ink", bg: "--surface", min: 4.5 },
  { fg: "--ink", bg: "--surface-2", min: 4.5 },
  { fg: "--ink-2", bg: "--canvas", min: 4.5 },
  { fg: "--ink-2", bg: "--canvas-sunk", min: 4.5 },
  { fg: "--ink-2", bg: "--surface", min: 4.5 },
  { fg: "--ink-2", bg: "--surface-2", min: 4.5 },
  { fg: "--muted", bg: "--canvas", min: 4.5 },
  { fg: "--muted", bg: "--canvas-sunk", min: 4.5 },
  { fg: "--muted", bg: "--surface", min: 4.5 },
  { fg: "--muted", bg: "--surface-2", min: 4.5 },
  { fg: "--accent-ink", bg: "--accent-soft", min: 4.5 },
  { fg: "--on-accent", bg: "--accent", min: 4.5 },
  // Non-text UI boundaries & focus outline on all surfaces
  { fg: "--control-border", bg: "--canvas", min: 3.0 },
  { fg: "--control-border", bg: "--canvas-sunk", min: 3.0 },
  { fg: "--control-border", bg: "--surface", min: 3.0 },
  { fg: "--control-border", bg: "--surface-2", min: 3.0 },
  { fg: "--accent", bg: "--canvas", min: 3.0 },
  { fg: "--accent", bg: "--canvas-sunk", min: 3.0 },
  { fg: "--accent", bg: "--surface", min: 3.0 },
  { fg: "--accent", bg: "--surface-2", min: 3.0 },
  // Chart palette on surface
  { fg: "--c1", bg: "--surface", min: 3.0 },
  { fg: "--c2", bg: "--surface", min: 3.0 },
  { fg: "--c3", bg: "--surface", min: 3.0 },
  { fg: "--c4", bg: "--surface", min: 3.0 },
  { fg: "--c5", bg: "--surface", min: 3.0 },
  { fg: "--c6", bg: "--surface", min: 3.0 },
]

const EXTENDED_PAIRS: readonly ContrastPair[] = [
  { fg: "--ok", bg: "--ok-soft", min: 4.5 },
  { fg: "--warn", bg: "--warn-soft", min: 4.5 },
  { fg: "--bad", bg: "--bad-soft", min: 4.5 },
  { fg: "--ai", bg: "--ai-soft", min: 4.5 },
  { fg: "--accent", bg: "--canvas", min: 4.5 },
  { fg: "--accent", bg: "--surface", min: 4.5 },
  { fg: "--accent", bg: "--accent-soft", min: 3.0 },
  { fg: "--accent", bg: "--ok-soft", min: 3.0 },
  { fg: "--accent", bg: "--warn-soft", min: 3.0 },
  { fg: "--accent", bg: "--bad-soft", min: 3.0 },
  { fg: "--accent", bg: "--ai-soft", min: 3.0 },
  { fg: "--chart-text", bg: "--surface", min: 4.5 },
  { fg: "--chart-axis", bg: "--surface", min: 3.0 },
  { fg: "--chart-axis", bg: "--canvas", min: 3.0 },
]

function evaluatePairs(
  themeName: string,
  tokens: Record<string, string>,
  pairs: readonly ContrastPair[],
): string[] {
  const failures: string[] = []
  for (const pair of pairs) {
    const fg = tokens[pair.fg]
    const bg = tokens[pair.bg]
    if (!fg || !bg) {
      failures.push(`${themeName}: missing ${pair.fg} or ${pair.bg}`)
      continue
    }
    const ratio = contrastRatio(fg, bg)
    if (ratio < pair.min) {
      failures.push(
        `${themeName}: ${pair.fg} (${fg}) on ${pair.bg} (${bg}) is ${ratio.toFixed(2)} (< ${String(pair.min)})`,
      )
    }
  }
  return failures
}

describe("UI-2 token contrast", () => {
  it("UI-2: every §11.1 token pair meets its contrast floor in light and dark", () => {
    expect(existsSync(TOKENS_PATH), "ui/tokens.css must exist").toBe(true)
    const css = readFileSync(TOKENS_PATH, "utf8")
    const blocks = extractThemeBlocks(css)

    expect(Object.keys(blocks.light).length).toBeGreaterThan(0)
    expect(Object.keys(blocks.dark).length).toBeGreaterThan(0)
    expect(Object.keys(blocks.mediaDark).length).toBeGreaterThan(0)

    const failures = [
      ...evaluatePairs("light", blocks.light, CORE_PAIRS),
      ...evaluatePairs("dark", blocks.dark, CORE_PAIRS),
      ...evaluatePairs("media-dark", blocks.mediaDark, CORE_PAIRS),
    ]
    expect(failures).toEqual([])
  })

  it("UI-2: a planted --muted: #77736A fails", () => {
    expect(existsSync(TOKENS_PATH), "ui/tokens.css must exist").toBe(true)
    const css = readFileSync(TOKENS_PATH, "utf8")
    const mutated = css.replace(/(--muted\s*:\s*)#[0-9a-fA-F]{3,6}/, "$1#77736A")
    const blocks = extractThemeBlocks(mutated)
    const failures = evaluatePairs("light", blocks.light, CORE_PAIRS)
    expect(failures.some((f) => f.includes("--muted") && f.includes("--canvas") && f.includes("4.30"))).toBe(true)
  })

  it("UI-2: --warn, --ok, --bad and --ai on their soft fills, --accent text on canvas, the focus colour on soft fills and --chart-text on surface meet 4.5 (text) or 3 (non-text) in both themes", () => {
    expect(existsSync(TOKENS_PATH), "ui/tokens.css must exist").toBe(true)
    const css = readFileSync(TOKENS_PATH, "utf8")
    const blocks = extractThemeBlocks(css)
    const failures = [
      ...evaluatePairs("light", blocks.light, EXTENDED_PAIRS),
      ...evaluatePairs("dark", blocks.dark, EXTENDED_PAIRS),
      ...evaluatePairs("media-dark", blocks.mediaDark, EXTENDED_PAIRS),
    ]
    expect(failures).toEqual([])
  })
})
