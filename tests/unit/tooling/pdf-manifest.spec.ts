import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import * as path from "node:path"

import { describe, expect, it } from "vitest"

import { validatePdfManifest } from "../../../scripts/release-check"

const ROOT = process.cwd()

describe("release/pdf-manifest.json", () => {
  it("AC-4: every committed PDF has a pdf-manifest row with sha256, origin and rights basis", () => {
    const real = validatePdfManifest(ROOT)
    expect(real.errors).toEqual([])
    expect(real.ok).toBe(true)
    expect(real.pdfCount).toBe(8)

    const dir = mkdtempSync(path.join(os.tmpdir(), "exhibit-pdfm-"))
    try {
      mkdirSync(path.join(dir, "release"), { recursive: true })
      mkdirSync(path.join(dir, "tests/fixtures"), { recursive: true })
      copyFileSync(
        path.join(ROOT, "release/pdf-manifest.json"),
        path.join(dir, "release/pdf-manifest.json"),
      )
      writeFileSync(path.join(dir, "tests/fixtures/unlisted.pdf"), "%PDF-1.4\n%%EOF\n", "utf8")
      const bad = validatePdfManifest(dir)
      expect(bad.ok).toBe(false)
      expect(bad.errors.join("\n")).toContain("unlisted.pdf")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
