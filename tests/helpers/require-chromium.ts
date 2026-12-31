import { existsSync, readdirSync } from "node:fs"
import * as path from "node:path"

import { chromium } from "@playwright/test"

const HEADLESS_BINS = ["chrome-headless-shell", "headless_shell", "chrome-headless-shell.exe"]

const CHROME_CHANNEL_PATHS: Readonly<Record<string, readonly string[]>> = {
  linux: ["/opt/google/chrome/chrome"],
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
}

function findChromeChannel(): string | null {
  const candidates =
    process.platform === "win32"
      ? [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]]
          .filter((base): base is string => Boolean(base))
          .map((base) => path.join(base, "Google", "Chrome", "Application", "chrome.exe"))
      : (CHROME_CHANNEL_PATHS[process.platform] ?? [])
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function findBinaryInShellDir(shellDir: string): string | null {
  for (const sub of readdirSync(shellDir)) {
    for (const bin of HEADLESS_BINS) {
      const candidate = path.join(shellDir, sub, bin)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

function findHeadlessShell(chromiumExec: string): string | null {
  if (!chromiumExec) {
    return null
  }
  if (existsSync(chromiumExec)) {
    return chromiumExec
  }
  const match = /^(.*)[/\\]chromium-(\d+)[/\\]/.exec(chromiumExec)
  if (!match) {
    return null
  }
  const shellDir = path.join(match[1], `chromium_headless_shell-${match[2]}`)
  return existsSync(shellDir) ? findBinaryInShellDir(shellDir) : null
}

export function requireChromium(ctx?: { readonly skip: (note?: string) => void }): string | null {
  const useChromeChannel = process.env.GITHUB_ACTIONS === "true"
  const found = useChromeChannel ? findChromeChannel() : findHeadlessShell(chromium.executablePath())
  if (found) {
    return found
  }
  const message = useChromeChannel
    ? "Playwright Chrome channel is missing. Run: npx playwright install chrome"
    : "Playwright Chromium headless shell is missing. Run: npx playwright install chromium-headless-shell"
  if (process.env.REQUIRE_CHROMIUM === "1" || !ctx) {
    throw new Error(message)
  }
  console.warn(`SKIPPED: ${message}`)
  ctx.skip(message)
  return null
}
