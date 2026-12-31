import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

import { describe, expect, it } from "vitest"

import { loadAllowlist } from "../../../scripts/release-check"
import { cloneNodeModules, linkNodeModulesForNextBuild } from "../../helpers/built-server"

const ROOT = process.cwd()

describe("release allowlist MU paths", () => {
  it("tooling: cloneNodeModules skips volatile cache dirs and preserves relative symlinks on cpSync fallback", () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "exhibit-clone-nm-")))
    try {
      const src = path.join(base, "src-node-modules")
      mkdirSync(path.join(src, "pkg/bin"), { recursive: true })
      mkdirSync(path.join(src, ".bin"), { recursive: true })
      mkdirSync(path.join(src, ".vitest-cache"), { recursive: true })
      mkdirSync(path.join(src, ".vite"), { recursive: true })
      mkdirSync(path.join(src, ".vite-temp"), { recursive: true })
      mkdirSync(path.join(src, ".cache"), { recursive: true })
      writeFileSync(path.join(src, "pkg/bin/tool.js"), "console.log('ok')\n", "utf8")
      writeFileSync(path.join(src, ".vitest-cache/entry"), "cache", "utf8")
      writeFileSync(path.join(src, ".vite/entry"), "cache", "utf8")
      writeFileSync(path.join(src, ".vite-temp/tmp.mjs"), "tmp", "utf8")
      writeFileSync(path.join(src, ".cache/entry"), "cache", "utf8")
      symlinkSync("../pkg/bin/tool.js", path.join(src, ".bin/tool"))

      const fastDest = path.join(base, "fast-dest")
      cloneNodeModules(src, fastDest)
      expect(existsSync(path.join(fastDest, "pkg/bin/tool.js"))).toBe(true)
      expect(readlinkSync(path.join(fastDest, ".bin/tool"))).toBe("../pkg/bin/tool.js")
      expect(existsSync(path.join(fastDest, ".vitest-cache"))).toBe(false)
      expect(existsSync(path.join(fastDest, ".vite"))).toBe(false)
      expect(existsSync(path.join(fastDest, ".vite-temp"))).toBe(false)
      expect(existsSync(path.join(fastDest, ".cache"))).toBe(false)

      // Force the cpSync fallback by hiding `cp` from PATH
      const fallbackDest = path.join(base, "fallback-dest")
      const emptyBin = path.join(base, "empty-bin")
      mkdirSync(emptyBin, { recursive: true })
      const prevPath = process.env.PATH
      process.env.PATH = emptyBin
      try {
        cloneNodeModules(src, fallbackDest)
      } finally {
        process.env.PATH = prevPath
      }
      expect(existsSync(path.join(fallbackDest, "pkg/bin/tool.js"))).toBe(true)
      expect(readlinkSync(path.join(fallbackDest, ".bin/tool"))).toBe("../pkg/bin/tool.js")
      expect(existsSync(path.join(fallbackDest, ".vitest-cache"))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("tooling: linkNodeModulesForNextBuild symlinks real node_modules, wraps next.config.mjs with turbopack.root, and requires next.config.mjs", async () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "exhibit-link-nm-")))
    try {
      const realNm = path.join(base, "real-node-modules")
      const symlinkedNm = path.join(base, "symlink-node-modules")
      mkdirSync(realNm, { recursive: true })
      symlinkSync(realNm, symlinkedNm)

      const appWithTs = path.join(base, "app-with-ts")
      mkdirSync(appWithTs, { recursive: true })
      writeFileSync(
        path.join(appWithTs, "next.config.mjs"),
        'export default { serverExternalPackages: ["sharp"], experimental: { authInterrupts: true } }\n',
        "utf8",
      )

      linkNodeModulesForNextBuild({ sourceNodeModules: symlinkedNm, appDir: appWithTs })
      expect(readlinkSync(path.join(appWithTs, "node_modules"))).toBe(realNm)
      expect(existsSync(path.join(appWithTs, "next.config.base.mjs"))).toBe(true)

      const loadedWithTs = (await import(pathToFileURL(path.join(appWithTs, "next.config.mjs")).href)) as {
        readonly default: {
          readonly serverExternalPackages?: readonly string[]
          readonly experimental?: { readonly authInterrupts?: boolean }
          readonly typescript?: { readonly ignoreBuildErrors?: boolean }
          readonly turbopack?: { readonly root?: string }
        }
      }
      expect(loadedWithTs.default.serverExternalPackages).toEqual(["sharp"])
      expect(loadedWithTs.default.experimental?.authInterrupts).toBe(true)
      expect(loadedWithTs.default.typescript).toBeUndefined()
      const tpRoot = loadedWithTs.default.turbopack?.root ?? ""
      expect(tpRoot.length).toBeGreaterThan(0)
      expect(realNm.startsWith(tpRoot)).toBe(true)
      expect(appWithTs.startsWith(tpRoot)).toBe(true)

      const appSkipTs = path.join(base, "app-skip-ts")
      mkdirSync(appSkipTs, { recursive: true })
      writeFileSync(path.join(appSkipTs, "next.config.mjs"), "export default { poweredByHeader: false }\n", "utf8")
      linkNodeModulesForNextBuild({ sourceNodeModules: realNm, appDir: appSkipTs, ignoreTypeErrors: true })
      const loadedSkipTs = (await import(pathToFileURL(path.join(appSkipTs, "next.config.mjs")).href)) as {
        readonly default: {
          readonly poweredByHeader?: boolean
          readonly typescript?: { readonly ignoreBuildErrors?: boolean }
        }
      }
      expect(loadedSkipTs.default.poweredByHeader).toBe(false)
      expect(loadedSkipTs.default.typescript?.ignoreBuildErrors).toBe(true)

      const missingConfigDir = path.join(base, "missing-config")
      mkdirSync(missingConfigDir, { recursive: true })
      expect(() => {
        linkNodeModulesForNextBuild({ sourceNodeModules: realNm, appDir: missingConfigDir })
      }).toThrow()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("tooling: release/allowlist.txt matches all nested MU paths", () => {
    const releaseCheckPatterns = loadAllowlist(ROOT)
    for (const sample of [
      "ui/tokens.css",
      "ui/prefs/theme.ts",
      "ui/shell/AppShell.tsx",
      "app/(gallery)/layout.tsx",
      "app/(gallery)/settings/appearance/page.tsx",
      "app/fonts/public-sans-latin-wght-normal.woff2",
      "app/styles.css",
      "tailwind.config.ts",
      "postcss.config.js",
      "playwright.ui.config.ts",
    ]) {
      expect(
        releaseCheckPatterns.some((re) => re.test(sample)),
        `release/allowlist.txt must match ${sample}`,
      ).toBe(true)
    }
  })
})
