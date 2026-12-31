import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import {
  checkLicences,
  generateThirdPartyLicences,
  type Lockfile,
} from "../../../scripts/check-licences"

const ROOT = process.cwd()

function makeBaseDir(lock: Lockfile, thirdParty?: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-lic-"))
  writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lock, null, 2), "utf8")
  copyFileSync(path.join(ROOT, "LICENSE"), path.join(dir, "LICENSE"))
  copyFileSync(path.join(ROOT, "NOTICE"), path.join(dir, "NOTICE"))
  const generated = thirdParty ?? generateThirdPartyLicences(lock)
  writeFileSync(path.join(dir, "THIRD_PARTY_LICENSES"), generated, "utf8")
  return dir
}

describe("check:licences", () => {
  it("AC-5: a planted GPL dependency fails and the lockfile passes", () => {
    const licenseText = readFileSync(path.join(ROOT, "LICENSE"), "utf8")
    expect(licenseText).toContain("Apache License")
    expect(licenseText).toContain("Version 2.0")

    const noticeText = readFileSync(path.join(ROOT, "NOTICE"), "utf8")
    expect(noticeText).toContain("libvips")
    expect(noticeText).toContain("LGPL-3.0-or-later")
    expect(noticeText).toMatch(/https?:\/\/.*libvips/i)

    const gplLock: Lockfile = {
      packages: {
        "": { name: "exhibit", version: "0.1.0" },
        "node_modules/evil-gpl": { version: "1.0.0", license: "GPL-3.0" },
      },
    }
    const gplDir = makeBaseDir(gplLock)
    try {
      const res = checkLicences(gplDir)
      expect(res.ok).toBe(false)
      expect(res.errors.join("\n")).toContain("evil-gpl")
    } finally {
      rmSync(gplDir, { recursive: true, force: true })
    }

    const lgplOtherLock: Lockfile = {
      packages: {
        "": { name: "exhibit", version: "0.1.0" },
        "node_modules/other-lgpl": {
          version: "1.0.0",
          license: "LGPL-3.0-or-later",
          optional: true,
        },
      },
    }
    const lgplOtherDir = makeBaseDir(lgplOtherLock)
    try {
      expect(checkLicences(lgplOtherDir).ok).toBe(false)
    } finally {
      rmSync(lgplOtherDir, { recursive: true, force: true })
    }

    const ccByOtherLock: Lockfile = {
      packages: {
        "": { name: "exhibit", version: "0.1.0" },
        "node_modules/not-caniuse": { version: "1.0.0", license: "CC-BY-4.0" },
      },
    }
    const ccByOtherDir = makeBaseDir(ccByOtherLock)
    try {
      expect(checkLicences(ccByOtherDir).ok).toBe(false)
    } finally {
      rmSync(ccByOtherDir, { recursive: true, force: true })
    }

    const sharpWasmKey = ["node_modules", "@img/sharp-wasm32"].join("/")
    const sharpOptionalLock: Lockfile = {
      packages: {
        "": { name: "exhibit", version: "0.1.0" },
        [sharpWasmKey]: {
          version: "0.34.0",
          license: "Apache-2.0 AND LGPL-3.0-or-later AND MIT",
          optional: true,
        },
      },
    }
    const sharpOptDir = makeBaseDir(sharpOptionalLock)
    try {
      expect(checkLicences(sharpOptDir).ok).toBe(true)
    } finally {
      rmSync(sharpOptDir, { recursive: true, force: true })
    }

    const sharpNonOptionalLock: Lockfile = {
      packages: {
        "": { name: "exhibit", version: "0.1.0" },
        [sharpWasmKey]: {
          version: "0.34.0",
          license: "Apache-2.0 AND LGPL-3.0-or-later AND MIT",
        },
      },
    }
    const sharpNonOptDir = makeBaseDir(sharpNonOptionalLock)
    try {
      expect(checkLicences(sharpNonOptDir).ok).toBe(false)
    } finally {
      rmSync(sharpNonOptDir, { recursive: true, force: true })
    }

    const realResult = checkLicences(ROOT)
    expect(realResult.errors).toEqual([])
    expect(realResult.ok).toBe(true)
  })

  it("AC-5: THIRD_PARTY_LICENSES lists every runtime dependency and check:licences only verifies", () => {
    const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8")) as Lockfile
    const thirdParty = readFileSync(path.join(ROOT, "THIRD_PARTY_LICENSES"), "utf8")

    for (const [pkgPath, entry] of Object.entries(lock.packages)) {
      if (pkgPath === "" || entry.dev || entry.devOptional) {
        continue
      }
      const name = pkgPath.replace(/^.*node_modules\//, "")
      expect(thirdParty, `runtime dep ${name} must appear in THIRD_PARTY_LICENSES`).toContain(name)
    }
    expect(thirdParty).toContain("caniuse-lite")
    expect(thirdParty).toContain("CC-BY-4.0")

    const staleDir = makeBaseDir(
      {
        packages: {
          "": { name: "exhibit", version: "0.1.0" },
          "node_modules/zod": { version: "4.6.7", license: "MIT" },
        },
      },
      "STALE CONTENT\n",
    )
    try {
      const checkRes = checkLicences(staleDir)
      expect(checkRes.ok).toBe(false)
      expect(readFileSync(path.join(staleDir, "THIRD_PARTY_LICENSES"), "utf8")).toBe(
        "STALE CONTENT\n",
      )
    } finally {
      rmSync(staleDir, { recursive: true, force: true })
    }
  })
})
